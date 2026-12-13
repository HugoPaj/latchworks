// Deterministic local DRC autofix: repairs the common built-in DRC findings (off-grid edges,
// exact cut sizes, minimum width and area, cut enclosure, same-net notches, spacing between
// nets, latch-up tap distance, process antenna) with small local edits, and maps foundry
// findings onto them.
//
// Every fix is tried speculatively and kept only when the built-in DRC count strictly drops,
// no short or open appears (extraction and ratsnest), and LVS does not get worse (when a
// circuit is given). Transistor channels, gates and other device geometry are never edited:
// a fix changes routed or hand-drawn shapes, or adds metal beside the device's own.
// Pure: no DOM, no Node. Everything process-specific comes from the layout's `DrcRules`.

import type { Circuit } from "./netlist.ts";
import { CUT_LINKS, LAYER, cutBox, type Box, type LayerName, type LayoutCell, type LayoutEnv, type LayoutRect, newShapeId } from "./layout-types.ts";
import { bboxOf, grow, overlaps, touches } from "./layout-spatial.ts";
import { runDrc, type DrcViolation } from "./layout-drc.ts";
import { computeRatsnest, extractLayout } from "./layout-extract.ts";
import { runLvs, type LvsReport } from "./layout-lvs.ts";
import { applyRouteSegments, assistRoute, drdSnapAndHalos, routeWidthOn, routingStack, shapeNets } from "./layout-router.ts";
import { addRouteSegment } from "./layout-route.ts";
import { withUpdatedBounds } from "./layout-instance.ts";
import { tieShapes } from "./layout-pcell.ts";

export type AutofixRule = "off-grid" | "cut-size" | "width" | "area" | "enclosure" | "notch" | "spacing" | "tap-distance" | "antenna";

/** Every rule the autofixer knows, in the order it works on them. */
export const AUTOFIX_RULES: AutofixRule[] = ["off-grid", "cut-size", "width", "enclosure", "notch", "area", "spacing", "tap-distance", "antenna"];

/** A finding from a foundry deck (Magic, KLayout): its rule name, layer and where it is (nm). */
export interface FoundryFinding {
  rule: string;
  layer?: string;
  bbox: Box;
  message?: string;
}

export interface AutofixOptions {
  /** With `env`: LVS is checked after every fix and a fix that makes it worse is refused. */
  circuit?: Circuit;
  env?: LayoutEnv;
  /** Only these rules (default: all of `AUTOFIX_RULES`). */
  rules?: AutofixRule[];
  /** Foundry findings to repair too: each is matched to the built-in finding at the same place. */
  foundry?: FoundryFinding[];
  /** Only violations that touch this box (nm). */
  region?: Box;
  /** Most fixes to apply (default 200). */
  maxFixes?: number;
}

export type AutofixKind = "snap" | "resize-cut" | "widen" | "extend" | "enclose" | "bridge" | "nudge" | "trim" | "reroute" | "tap" | "jump";

export interface AutofixAction {
  rule: string;
  layer: LayerName;
  kind: AutofixKind;
  /** The shapes it changed or removed. */
  shapes: string[];
  /** The shapes it added. */
  added: string[];
  message: string;
  /** Where (µm): x1, y1, x2, y2. */
  atUm: [number, number, number, number];
  /** Built-in DRC violations before and after this fix. */
  before: number;
  after: number;
  /** It repairs a foundry finding. */
  foundry?: string;
}

export interface AutofixSkip {
  rule: string;
  layer: string;
  atUm: [number, number, number, number];
  /** Why no local fix was applied. */
  reason: string;
  /** What to do instead. */
  fix: string;
  foundry?: string;
}

export interface AutofixResult {
  layout: LayoutCell;
  /** Built-in violations that went away. */
  fixed: number;
  /** Built-in violations still there. */
  remaining: number;
  before: number;
  applied: AutofixAction[];
  skipped: AutofixSkip[];
  /** LVS before and after (with a circuit). */
  lvs?: { before: string; after: string; clean: boolean };
  summary: string;
}

const gridOf = (l: Pick<LayoutCell, "rules">) => (l.rules.grid && l.rules.grid > 0 ? l.rules.grid : 5);
const floorTo = (v: number, g: number) => Math.floor(v / g) * g || 0;
const ceilTo = (v: number, g: number) => Math.ceil(v / g) * g || 0;
const roundTo = (v: number, g: number) => Math.round(v / g) * g || 0;
const umBox = (b: Box): [number, number, number, number] => [b.x1 / 1000, b.y1 / 1000, b.x2 / 1000, b.y2 / 1000];
const um = (nm: number) => `${(nm / 1000).toFixed(3).replace(/\.?0+$/, "") || "0"} µm`;
const outward = (b: Box, g: number): Box => ({ x1: floorTo(b.x1, g), y1: floorTo(b.y1, g), x2: ceilTo(b.x2, g), y2: ceilTo(b.y2, g) });

/** Device geometry the autofixer never edits (and never adds to, except metal beside it). */
const PROTECTED_ROLES = new Set<LayoutRect["role"]>(["channel", "gate", "sd", "body", "plate", "keepout", "pin", "cell", "fill", "well", "implant", "guard", "tap", "dummy", "head", "bar"]);

/** A routed or hand-drawn shape of this cell (not inside a placed sub-cell or a device). */
export function isAutofixEditable(s: LayoutRect): boolean {
  return !s.id.includes("/") && !s.device && (s.role === "route" || s.role === "user");
}

/** Shapes whose edges may be snapped to the grid: anything of this cell that is not a device's working geometry. */
const snappable = (s: LayoutRect) => !s.id.includes("/") && !PROTECTED_ROLES.has(s.role) && !(s.device && (s.layer === "DIFF" || s.layer === "POLY"));
/** Metal of this cell that new metal may be added beside (any role but keep-out, pins and fill). */
const extendableMetal = (s: LayoutRect) => !s.id.includes("/") && LAYER[s.layer].kind === "metal" && s.role !== "keepout" && s.role !== "pin" && s.role !== "fill";

interface Candidate {
  kind: AutofixKind;
  message: string;
  /** Shapes replaced or removed. */
  remove: string[];
  /** Shapes added (or the replacements of removed ones), checked for shorts before trying. */
  add: LayoutRect[];
  /** For candidates that are more than a shape swap (a reroute, a tie with its wire). */
  make?: (l: LayoutCell) => LayoutCell | null;
  net?: string;
}

interface State {
  layout: LayoutCell;
  drc: DrcViolation[];
  rats: number;
  shorts: number;
  lvsScore: number;
  lvs?: LvsReport;
}

const lvsScore = (r: LvsReport) => r.missingInLayout.length + r.extraInLayout.length + r.paramMismatches.length + r.netMismatches.length;

const keyOf = (v: DrcViolation) => `${v.rule}|${v.layer}|${v.required}|${v.message}|${v.bbox.x1},${v.bbox.y1},${v.bbox.x2},${v.bbox.y2}|${[...v.shapes].sort().join(",")}`;

/** Cut layers that join `layer` to its neighbours (a metal added there connects through them). */
function linkedCuts(layer: LayerName): LayerName[] {
  return CUT_LINKS.filter(([, ls]) => ls.includes(layer)).map(([c]) => c);
}

/**
 * Repairs the built-in DRC findings of a layout with local edits; see the file comment. Returns
 * the repaired layout and an exact account: what was fixed (each action with the DRC count
 * before and after), and what was left with why and what to do (usually a reroute or a
 * placement change no local edit can make).
 */
export function autofixLayoutDrc(layout: LayoutCell, opts: AutofixOptions = {}): AutofixResult {
  const rules = new Set<string>(opts.rules ?? AUTOFIX_RULES);
  const g = gridOf(layout);
  const lam = layout.lambda;
  const maxFixes = opts.maxFixes ?? 200;
  const withLvs = !!(opts.circuit && opts.env);

  const measure = (L: LayoutCell, drc = runDrc(L)): State => {
    const ex = extractLayout(L);
    const st: State = { layout: L, drc, rats: computeRatsnest(L, ex).length, shorts: ex.shorts.length, lvsScore: 0 };
    if (withLvs) {
      st.lvs = runLvs(opts.circuit!, L, opts.env!);
      st.lvsScore = lvsScore(st.lvs);
    }
    return st;
  };
  let cur = measure(layout);
  const startLvs = cur.lvs;
  const before = cur.drc.length;
  const applied: AutofixAction[] = [];
  const reasons = new Map<string, { reason: string; fix: string }>();
  const foundryOf = new Map<string, string>();
  const skipped: AutofixSkip[] = [];

  // Foundry findings: each is matched to the built-in finding at the same place, or reported.
  for (const f of opts.foundry ?? []) {
    const near = grow(f.bbox, 2 * lam);
    const hits = cur.drc.filter((v) => overlaps(near, v.bbox) || touches(near, v.bbox));
    if (hits.length) for (const v of hits) foundryOf.set(keyOf(v), f.rule);
    else if (/grid/i.test(f.rule)) {
      // An off-grid finding the built-in DRC does not see (a coarser foundry grid): snap the shapes there.
      const fg = /(\d+)\s*nm/i.exec(f.message ?? "")?.[1];
      const step = fg ? Math.max(g, Number(fg)) : g;
      const shapes = cur.layout.shapes.filter((s) => snappable(s) && (overlaps(near, s) || touches(near, s)) && (!f.layer || s.layer === f.layer) && [s.x1, s.y1, s.x2, s.y2].some((c) => c % step !== 0));
      if (!shapes.length) {
        skipped.push({ rule: f.rule, layer: f.layer ?? "?", atUm: umBox(f.bbox), reason: "No editable shape off the grid there (it belongs to a device or a placed cell).", fix: "Snap the device or cell placement to the grid, or regenerate it.", foundry: f.rule });
        continue;
      }
      const snapped = shapes.map((s) => ({ ...s, ...outward(s, step) }));
      const ids = new Set(shapes.map((s) => s.id));
      const L = withUpdatedBounds(cur.layout, cur.layout.shapes.map((s) => (ids.has(s.id) ? snapped.find((x) => x.id === s.id)! : s)));
      const next = measure(L);
      if (next.drc.length <= cur.drc.length && next.rats <= cur.rats && next.shorts <= cur.shorts && next.lvsScore <= cur.lvsScore) {
        applied.push({ rule: f.rule, layer: shapes[0].layer, kind: "snap", shapes: [...ids], added: [], message: `Snapped ${shapes.length} shape${shapes.length > 1 ? "s" : ""} to the ${step} nm grid the foundry deck checks.`, atUm: umBox(f.bbox), before: cur.drc.length, after: next.drc.length, foundry: f.rule });
        cur = next;
      } else skipped.push({ rule: f.rule, layer: f.layer ?? "?", atUm: umBox(f.bbox), reason: "Snapping the shapes there would add a violation, an open or a short.", fix: "Move the shapes onto the grid by hand.", foundry: f.rule });
    } else {
      skipped.push({ rule: f.rule, layer: f.layer ?? "?", atUm: umBox(f.bbox), reason: "The built-in DRC does not reproduce this foundry finding, so no local fix can be verified.", fix: f.message ? `Fix it by hand: ${f.message}` : "Look at the finding in the foundry report and fix it by hand (render the region with inspect_layout_digest).", foundry: f.rule });
    }
  }

  const prio = (v: DrcViolation) => AUTOFIX_RULES.indexOf(v.rule as AutofixRule);
  const wanted = (v: DrcViolation) => rules.has(v.rule) && prio(v) >= 0 && (!opts.region || overlaps(grow(opts.region, lam), v.bbox) || touches(opts.region, v.bbox));
  const tried = new Set<string>();

  for (let guard = 0; applied.length < maxFixes && guard < 4 * before + 50; guard++) {
    const todo = cur.drc.filter((v) => wanted(v) && !tried.has(keyOf(v))).sort((a, b) => prio(a) - prio(b));
    if (!todo.length) break;
    const v = todo[0];
    const key = keyOf(v);
    tried.add(key);
    const nets = shapeNets(cur.layout);
    const ctx = { L: cur.layout, flat: nets.flat, netOf: nets.netOf, nets, g, lam };
    let cands: Candidate[];
    try {
      cands = proposals(v, ctx);
    } catch {
      cands = [];
    }
    if (!cands.length) {
      reasons.set(key, noFixReason(v, ctx));
      continue;
    }
    let done = false;
    let why = "";
    for (const c of cands) {
      if (!shortFree(c, ctx)) {
        why ||= "every local edit would touch another net's shape (a short)";
        continue;
      }
      let L: LayoutCell | null;
      if (c.make) L = c.make(cur.layout);
      else {
        const rm = new Set(c.remove);
        L = withUpdatedBounds(cur.layout, [...cur.layout.shapes.filter((s) => !rm.has(s.id)), ...c.add]);
      }
      if (!L) continue;
      const drc = runDrc(L);
      if (drc.length >= cur.drc.length) {
        why ||= "every local edit leaves as many violations or adds new ones";
        continue;
      }
      const next = measure(L, drc);
      if (next.shorts > cur.shorts || next.rats > cur.rats) {
        why ||= "every local edit would open or short a net";
        continue;
      }
      if (next.lvsScore > cur.lvsScore) {
        why ||= "every local edit would make LVS worse";
        continue;
      }
      const oldIds = new Set(cur.layout.shapes.map((s) => s.id));
      applied.push({ rule: v.rule, layer: v.layer, kind: c.kind, shapes: c.remove, added: L.shapes.filter((s) => !oldIds.has(s.id)).map((s) => s.id), message: c.message, atUm: umBox(v.bbox), before: cur.drc.length, after: next.drc.length, ...(foundryOf.has(key) ? { foundry: foundryOf.get(key) } : {}) });
      cur = next;
      done = true;
      // The layout changed: findings that had no fix before may have one now.
      tried.clear();
      break;
    }
    if (!done)
      reasons.set(key, {
        reason: `No local fix kept: ${why || "none of the edits helped"}.`,
        fix:
          v.rule === "spacing"
            ? `${v.fix} This needs a reroute or a placement change (assist_route around it, move a device).`
            : v.rule === "antenna"
              ? `${v.fix} No jump to the next metal cleared it (a cumulative rule, or a net with no diffusion, needs a diode): draw an antenna diode on the net beside the gate, or route the net down to a diffusion before the long run.`
              : v.fix,
      });
  }

  for (const v of cur.drc) {
    const r =
      reasons.get(keyOf(v)) ??
      (!rules.has(v.rule)
        ? { reason: `"${v.rule}" was not asked for.`, fix: v.fix }
        : prio(v) < 0
          ? { reason: `The autofixer has no local fix for "${v.rule}" findings.`, fix: v.fix }
          : !wanted(v)
            ? { reason: "Outside the region asked for.", fix: v.fix }
            : { reason: "It appeared or moved while other findings were fixed; run the autofix again.", fix: v.fix });
    skipped.push({ rule: v.rule, layer: v.layer, atUm: umBox(v.bbox), ...r, ...(foundryOf.has(keyOf(v)) ? { foundry: foundryOf.get(keyOf(v)) } : {}) });
  }
  const remaining = cur.drc.length;
  const fixed = Math.max(0, before - remaining);
  const out: AutofixResult = {
    layout: cur.layout,
    fixed,
    remaining,
    before,
    applied,
    skipped,
    summary: before === 0 && !(opts.foundry ?? []).length
      ? "DRC clean: nothing to fix."
      : `${fixed} of ${before} built-in DRC violation${before === 1 ? "" : "s"} fixed with ${applied.length} local edit${applied.length === 1 ? "" : "s"}; ${remaining} remain${remaining ? " (see skipped for why and what to do)" : ""}.`,
  };
  if (withLvs && startLvs && cur.lvs) out.lvs = { before: startLvs.verdict, after: cur.lvs.verdict, clean: cur.lvs.clean };
  return out;
}

interface Ctx {
  L: LayoutCell;
  flat: LayoutCell;
  netOf: (s: LayoutRect) => string | undefined;
  nets: ReturnType<typeof shapeNets>;
  g: number;
  lam: number;
}

/** Added metal must not touch another net's shape on its layer or a cut that joins it. */
function shortFree(c: Candidate, ctx: Ctx): boolean {
  const rm = new Set(c.remove);
  for (const a of c.add) {
    const net = c.net ?? a.net;
    if (!net) continue;
    const layers = new Set<LayerName>([a.layer, ...(LAYER[a.layer].kind === "metal" || a.layer === "POLY" || a.layer === "DIFF" ? linkedCuts(a.layer) : [])]);
    for (const s of ctx.flat.shapes) {
      if (rm.has(s.id) || !layers.has(s.layer) || s.role === "keepout" || s.layer === "BOUNDARY") continue;
      if (!(overlaps(a, s) || touches(a, s))) continue;
      const n = ctx.netOf(s);
      if (n && n.replace(/#\d+$/, "") !== net.replace(/#\d+$/, "")) return false;
    }
  }
  return true;
}

function noFixReason(v: DrcViolation, ctx: Ctx): { reason: string; fix: string } {
  const shapes = v.shapes.map((id) => ctx.flat.shapes.find((s) => s.id === id)).filter((s): s is LayoutRect => !!s);
  if (shapes.some((s) => s.id.includes("/"))) return { reason: "The shapes are inside a placed sub-cell; fix it in that cell.", fix: `Descend into the placed cell and fix it there: ${v.fix}` };
  if (shapes.length && shapes.every((s) => s.device || PROTECTED_ROLES.has(s.role))) return { reason: "Only device geometry is involved; the autofixer never edits transistors, resistors or capacitors.", fix: `Change the device's parameters or PCell options (regenerate_device), or move it: ${v.fix}` };
  return { reason: "No local edit applies to it.", fix: v.fix };
}

/** The candidate edits for one violation, best first. */
function proposals(v: DrcViolation, ctx: Ctx): Candidate[] {
  const { L, flat, netOf, g, lam } = ctx;
  const top = (id: string) => L.shapes.find((s) => s.id === id);
  const netFor = (s: LayoutRect) => netOf(flat.shapes.find((f) => f.id === s.id) ?? s) ?? s.net;
  const clear = (b: Box, layer: LayerName, net: string | undefined, ignore: string[]) => drdSnapAndHalos(L, b, layer, net, { nets: ctx.nets, ignore, snapNm: 0 }).violations.length === 0;
  const out: Candidate[] = [];
  switch (v.rule) {
    case "off-grid": {
      const s = top(v.shapes[0]);
      if (!s || !snappable(s)) return [];
      const kinds: Box[] = [outward(s, g), { x1: roundTo(s.x1, g), y1: roundTo(s.y1, g), x2: roundTo(s.x2, g), y2: roundTo(s.y2, g) }];
      const dx = roundTo(s.x1, g) - s.x1, dy = roundTo(s.y1, g) - s.y1;
      kinds.push({ x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy });
      for (const b of kinds) if (b.x2 > b.x1 && b.y2 > b.y1) out.push({ kind: "snap", message: `Snapped ${s.id} (${LAYER[s.layer].label}) to the ${g} nm grid.`, remove: [s.id], add: [{ ...s, ...b }], net: netFor(s) });
      return out;
    }
    case "cut-size": {
      const s = top(v.shapes[0]);
      if (!s || s.id.includes("/")) return [];
      const b = cutBox(L.rules, s.layer, s);
      return [{ kind: "resize-cut", message: `Resized ${s.id} to the exact ${LAYER[s.layer].label} cut size.`, remove: [s.id], add: [{ ...s, ...b }], net: netFor(s) }];
    }
    case "width": {
      const s = top(v.shapes[0]);
      if (!s || !isAutofixEditable(s)) return [];
      const need = ceilTo(v.required - v.value, g);
      const horiz = s.x2 - s.x1 >= s.y2 - s.y1; // narrow in y: widen in y
      const half = ceilTo(need / 2, g);
      const boxes: Box[] = horiz
        ? [{ ...s, y1: s.y1 - half, y2: s.y2 + half }, { ...s, y2: s.y2 + need }, { ...s, y1: s.y1 - need }]
        : [{ ...s, x1: s.x1 - half, x2: s.x2 + half }, { ...s, x2: s.x2 + need }, { ...s, x1: s.x1 - need }];
      const net = netFor(s);
      for (const b of boxes) {
        const r = { x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2 };
        if (clear(r, s.layer, net, [s.id])) out.push({ kind: "widen", message: `Widened ${s.id} (${LAYER[s.layer].label}) to ${um(Math.min(r.x2 - r.x1, r.y2 - r.y1))}.`, remove: [s.id], add: [{ ...s, ...r }], net });
      }
      return out;
    }
    case "area": {
      const group = v.shapes.map(top).filter((s): s is LayoutRect => !!s && extendableMetal(s));
      if (!group.length) return [];
      const deficit = v.required - v.value;
      const B = bboxOf(group);
      const net = netFor(group[0]);
      const edits: { s: LayoutRect; b: Box; dir: string }[] = [];
      for (const s of group) {
        const w = s.x2 - s.x1, h = s.y2 - s.y1;
        const ex = ceilTo(deficit / h, g), ey = ceilTo(deficit / w, g);
        if (s.x2 === B.x2) edits.push({ s, b: { x1: s.x2, y1: s.y1, x2: s.x2 + ex, y2: s.y2 }, dir: "right" });
        if (s.x1 === B.x1) edits.push({ s, b: { x1: s.x1 - ex, y1: s.y1, x2: s.x1, y2: s.y2 }, dir: "left" });
        if (s.y2 === B.y2) edits.push({ s, b: { x1: s.x1, y1: s.y2, x2: s.x2, y2: s.y2 + ey }, dir: "up" });
        if (s.y1 === B.y1) edits.push({ s, b: { x1: s.x1, y1: s.y1 - ey, x2: s.x2, y2: s.y1 }, dir: "down" });
      }
      edits.sort((a, b) => (a.b.x2 - a.b.x1) * (a.b.y2 - a.b.y1) - (b.b.x2 - b.b.x1) * (b.b.y2 - b.b.y1));
      for (const e of edits) {
        if (!clear(e.b, e.s.layer, net, group.map((s) => s.id))) continue;
        if (isAutofixEditable(e.s)) {
          const grown = { ...e.s, x1: Math.min(e.s.x1, e.b.x1), y1: Math.min(e.s.y1, e.b.y1), x2: Math.max(e.s.x2, e.b.x2), y2: Math.max(e.s.y2, e.b.y2) };
          out.push({ kind: "extend", message: `Extended ${e.s.id} ${e.dir} to meet the ${LAYER[e.s.layer].label} minimum area.`, remove: [e.s.id], add: [grown], net });
        } else {
          const id = newShapeId("af");
          out.push({ kind: "extend", message: `Added ${LAYER[e.s.layer].label} ${e.dir} of ${e.s.id} to meet the minimum area.`, remove: [], add: [{ id, layer: e.s.layer, ...e.b, ...(net ? { net } : {}), role: "route" }], net });
        }
      }
      return out;
    }
    case "enclosure": {
      const s = flat.shapes.find((x) => x.id === v.shapes[0]);
      if (!s || s.id.includes("/")) return [];
      const net = netOf(s) ?? s.net;
      for (const r of L.rules.minEnclosure) {
        if (r.inner !== v.layer || (r.value !== v.required && (r.ends ?? -1) !== v.required)) continue;
        const outerMetal = r.outer.find((l) => LAYER[l].kind === "metal");
        if (!outerMetal || r.outer.some((l) => LAYER[l].kind !== "metal")) continue;
        const ends = r.ends ?? r.value;
        const boxes = [grow(s, r.value)];
        if (ends > r.value) boxes.unshift({ x1: s.x1 - ends, y1: s.y1 - r.value, x2: s.x2 + ends, y2: s.y2 + r.value }, { x1: s.x1 - r.value, y1: s.y1 - ends, x2: s.x2 + r.value, y2: s.y2 + ends });
        for (const b0 of boxes) {
          // At least the layer's width, so the pad is not a width violation of its own.
          const w = L.rules.minWidth[outerMetal] ?? 0;
          const b1 = { ...b0 };
          if (b1.x2 - b1.x1 < w) { const d = (w - (b1.x2 - b1.x1)) / 2; b1.x1 -= d; b1.x2 += d; }
          if (b1.y2 - b1.y1 < w) { const d = (w - (b1.y2 - b1.y1)) / 2; b1.y1 -= d; b1.y2 += d; }
          const b = outward(b1, g);
          if (!clear(b, outerMetal, net, [])) continue;
          out.push({ kind: "enclose", message: `Added a ${LAYER[outerMetal].label} pad around ${s.id} for the ${um(r.value)}${ends > r.value ? ` / ${um(ends)}` : ""} enclosure.`, remove: [], add: [{ id: newShapeId("af"), layer: outerMetal, ...b, ...(net ? { net } : {}), role: "via" }], net });
        }
      }
      return out;
    }
    case "notch": {
      const [a, b] = v.shapes.map((id) => flat.shapes.find((s) => s.id === id));
      if (!a || !b) return [];
      const net = netOf(a) ?? a.net;
      const w = L.rules.minWidth[v.layer] ?? 0;
      const gap = outward(v.bbox, g);
      const vertical = gap.x2 - gap.x1 <= gap.y2 - gap.y1 ? a.x2 <= b.x1 || b.x2 <= a.x1 : false;
      const boxes = [gap];
      // A bridge as wide as the layer allows, centred on the gap.
      const grownB = { ...gap };
      if (vertical || gap.y2 - gap.y1 < w) {
        if (gap.y2 - gap.y1 < w) { const d = ceilTo((w - (gap.y2 - gap.y1)) / 2, g); grownB.y1 -= d; grownB.y2 += d; }
      }
      if (gap.x2 - gap.x1 < w && !(a.x2 <= b.x1 || b.x2 <= a.x1)) { const d = ceilTo((w - (gap.x2 - gap.x1)) / 2, g); grownB.x1 -= d; grownB.x2 += d; }
      if (JSON.stringify(grownB) !== JSON.stringify(gap)) boxes.push(grownB);
      for (const bx of boxes) if (bx.x2 > bx.x1 && bx.y2 > bx.y1) out.push({ kind: "bridge", message: `Filled the ${um(v.value)} notch between ${a.id} and ${b.id} on net ${net ?? "?"}.`, remove: [], add: [{ id: newShapeId("af"), layer: v.layer, ...bx, ...(net ? { net } : {}), role: "route" }], net });
      return out;
    }
    case "spacing": {
      const pair = v.shapes.map((id) => flat.shapes.find((s) => s.id === id)).filter((s): s is LayoutRect => !!s);
      if (pair.length !== 2) return [];
      const deficit = ceilTo(v.required - v.value, g);
      for (const [x, y] of [[pair[0], pair[1]], [pair[1], pair[0]]]) {
        const s = top(x.id);
        if (!s || !isAutofixEditable(s)) continue;
        const net = netFor(s);
        const sepX = s.x2 <= y.x1 ? -1 : y.x2 <= s.x1 ? 1 : 0; // the side to move s toward
        const sepY = s.y2 <= y.y1 ? -1 : y.y2 <= s.y1 ? 1 : 0;
        const moves: [number, number][] = [];
        if (sepX) moves.push([sepX * deficit, 0]);
        if (sepY) moves.push([0, sepY * deficit]);
        if (!sepX && !sepY) continue;
        for (const [dx, dy] of moves) {
          const b = { x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy };
          if (clear(b, s.layer, net, [s.id])) out.push({ kind: "nudge", message: `Moved ${s.id} (${LAYER[s.layer].label}) ${um(Math.abs(dx || dy))} away from ${y.id}.`, remove: [s.id], add: [{ ...s, ...b }], net });
        }
        // Pull the facing edge back when the shape stays wide enough.
        const w = L.rules.minWidth[s.layer] ?? 0;
        const trims: Box[] = [];
        if (sepX < 0 && s.x2 - deficit - s.x1 >= w) trims.push({ ...s, x2: s.x2 - deficit });
        if (sepX > 0 && s.x2 - (s.x1 + deficit) >= w) trims.push({ ...s, x1: s.x1 + deficit });
        if (sepY < 0 && s.y2 - deficit - s.y1 >= w) trims.push({ ...s, y2: s.y2 - deficit });
        if (sepY > 0 && s.y2 - (s.y1 + deficit) >= w) trims.push({ ...s, y1: s.y1 + deficit });
        for (const t of trims) {
          const b = { x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2 };
          out.push({ kind: "trim", message: `Pulled the edge of ${s.id} (${LAYER[s.layer].label}) back ${um(deficit)} from ${y.id}.`, remove: [s.id], add: [{ ...s, ...b }], net });
        }
        // Fallback: route the wire again around the other net (its two ends are the endpoints).
        if (net && s.role === "route") {
          const horiz = s.x2 - s.x1 >= s.y2 - s.y1;
          const width = Math.min(s.x2 - s.x1, s.y2 - s.y1);
          const mid = horiz ? (s.y1 + s.y2) / 2 : (s.x1 + s.x2) / 2;
          const from = horiz ? { x: s.x1 + width / 2, y: mid } : { x: mid, y: s.y1 + width / 2 };
          const to = horiz ? { x: s.x2 - width / 2, y: mid } : { x: mid, y: s.y2 - width / 2 };
          const sid = s.id;
          out.push({
            kind: "reroute",
            message: `Rerouted ${sid} on net ${net} around ${y.id} with the assisted router.`,
            remove: [sid],
            add: [],
            make: (L0) => {
              const without = withUpdatedBounds(L0, L0.shapes.filter((q) => q.id !== sid));
              const r = assistRoute(without, { net, from: { x: roundTo(from.x, g), y: roundTo(from.y, g) }, to: { x: roundTo(to.x, g), y: roundTo(to.y, g) }, startLayer: s.layer, endLayer: s.layer, width, maxNodes: 60_000, maxDetour: 0 });
              return r.ok ? applyRouteSegments(without, r.segments) : null;
            },
          });
        }
      }
      return out;
    }
    case "antenna": {
      // Break the long run on its layer and jump the gap on the next metal up: the part that
      // stays with the gate is short, and the rest joins it only when the upper metal is built.
      // Tried near either end and in the middle (the gate may be on either side), on the longest
      // editable wires of the island; the DRC, open/short and LVS checks pick one that clears it.
      const stack = routingStack(L);
      const upper = v.layer === "POLY" ? stack[0] : stack[stack.indexOf(v.layer) + 1];
      if (!upper || (v.layer !== "POLY" && !stack.includes(v.layer))) return [];
      const len = (s: LayoutRect) => Math.max(s.x2 - s.x1, s.y2 - s.y1);
      const wires = v.shapes
        .map(top)
        .filter((s): s is LayoutRect => !!s && isAutofixEditable(s) && s.layer === v.layer && !s.points)
        .sort((a, b) => len(b) - len(a) || (a.id < b.id ? -1 : 1))
        .slice(0, 3);
      const sp = ceilTo(L.rules.minSpacing[v.layer] ?? 3 * lam, g);
      const pad = ceilTo(Math.max(routeWidthOn(L, upper), routeWidthOn(L, v.layer)), g) * 2;
      for (const s of wires) {
        const net = netFor(s);
        if (!net) continue;
        const horiz = s.x2 - s.x1 >= s.y2 - s.y1;
        const a0 = horiz ? s.x1 : s.y1, a1 = horiz ? s.x2 : s.y2;
        const across = roundTo(horiz ? (s.y1 + s.y2) / 2 : (s.x1 + s.x2) / 2, g);
        const reach = 2 * pad + sp;
        if (a1 - a0 < 2 * reach + sp) continue;
        const centres = [a0 + reach, roundTo((a0 + a1) / 2, g), a1 - reach].map((c) => roundTo(c, g));
        for (const c of [...new Set(centres)]) {
          const gap1 = c - Math.floor(sp / 2 / g) * g, gap2 = gap1 + sp;
          if (gap1 - a0 < pad || a1 - gap2 < pad) continue;
          const pa = horiz ? { x: gap1 - pad / 2, y: across } : { x: across, y: gap1 - pad / 2 };
          const pb = horiz ? { x: gap2 + pad / 2, y: across } : { x: across, y: gap2 + pad / 2 };
          const sid = s.id;
          out.push({
            kind: "jump",
            message: `Broke ${sid} (${LAYER[s.layer].label}) on net ${net} ${um(Math.min(gap1 - a0, a1 - gap2))} from its end and jumped the gap on ${LAYER[upper].label}, so the long run joins the gate only when ${LAYER[upper].label} is built.`,
            remove: [sid],
            add: [],
            net,
            make: (L0) => {
              const first = horiz ? { ...s, x2: gap1 } : { ...s, y2: gap1 };
              const second = { ...s, id: newShapeId("af"), ...(horiz ? { x1: gap2 } : { y1: gap2 }) };
              const cut = withUpdatedBounds(L0, [...L0.shapes.filter((q) => q.id !== sid), first, second]);
              return addRouteSegment(cut, { net, layer: upper, points: [pa, pb], startLayer: v.layer, endLayer: v.layer, gridUm: g / 1000 });
            },
          });
        }
      }
      return out;
    }
    case "tap-distance": {
      const well = /N-well tap/.test(v.message);
      const implant: LayerName = well ? "NIMP" : "PIMP";
      const wells = flat.shapes.filter((s) => s.layer === "NWELL");
      const inWell = (b: Box) => wells.some((w) => b.x1 >= w.x1 && b.x2 <= w.x2 && b.y1 >= w.y1 && b.y2 <= w.y2);
      const ties = flat.shapes.filter((s) => s.layer === "DIFF" && (s.role === "tap" || s.role === "guard") && inWell(s) === well);
      const net = ties.map((t) => netOf(t)).find((n) => !!n && !/^net\d+$/.test(n));
      if (!net) return [];
      const metal = flat.shapes.filter((s) => s.layer === "MET1" && netOf(s) === net);
      if (!metal.length) return [];
      const f = v.bbox;
      const d = 8 * lam;
      const spots = [
        { x: (f.x1 + f.x2) / 2, y: f.y2 + d },
        { x: (f.x1 + f.x2) / 2, y: f.y1 - d },
        { x: f.x1 - d, y: (f.y1 + f.y2) / 2 },
        { x: f.x2 + d, y: (f.y1 + f.y2) / 2 },
      ];
      for (const p0 of spots) {
        const p = { x: roundTo(p0.x, g), y: roundTo(p0.y, g) };
        const t = tieShapes(L.rules, p.x, p.y, implant, net);
        const tb = bboxOf(t.shapes);
        if (well && !inWell(grow(tb, L.rules.minEnclosure.find((r) => r.inner === "DIFF" && r.outer.includes("NWELL"))?.value ?? 0))) continue;
        if (flat.shapes.some((s) => s.layer !== "NWELL" && s.layer !== "BOUNDARY" && s.role !== "keepout" && overlaps(grow(tb, L.rules.minSpacing.DIFF ?? lam), s))) continue;
        const pad = t.shapes.find((s) => s.layer === "MET1");
        const target = metal.reduce((best, s) => (Math.hypot((s.x1 + s.x2) / 2 - p.x, (s.y1 + s.y2) / 2 - p.y) < Math.hypot((best.x1 + best.x2) / 2 - p.x, (best.y1 + best.y2) / 2 - p.y) ? s : best));
        const shapes = t.shapes.map((s) => ({ ...s, id: newShapeId("af") }));
        out.push({
          kind: "tap",
          message: `Added a ${well ? "well" : "substrate"} tie on ${net} ${um(Math.round(Math.hypot(p.x - (f.x1 + f.x2) / 2, p.y - (f.y1 + f.y2) / 2)))} from the far diffusion, wired to ${target.id}.`,
          remove: [],
          add: shapes,
          net,
          make: (L0) => {
            const withTie = withUpdatedBounds(L0, [...L0.shapes, ...shapes]);
            if (!pad) return withTie;
            const to = { x: roundTo(Math.min(Math.max(p.x, target.x1), target.x2), g), y: roundTo(Math.min(Math.max(p.y, target.y1), target.y2), g) };
            const r = assistRoute(withTie, { net, from: p, to, startLayer: "MET1", endLayer: "MET1", maxNodes: 60_000, maxDetour: 0 });
            return r.ok ? applyRouteSegments(withTie, r.segments) : null;
          },
        });
      }
      return out;
    }
  }
  return out;
}


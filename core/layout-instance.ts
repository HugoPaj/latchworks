// Interactive editing of placed instances: move, turn and mirror a device (or matched pair)
// with its own wiring and any foundry-cell placements it owns, snapped to the grid; and the
// bounds update and instance grouping the other editing operations share.
// Pure; nothing here names a specific PDK.

import { LAYER, type Box, type LayoutCell, type LayoutDevice, type LayoutPin, type LayoutRect, type LayoutRef, type RefRotation } from "./layout-types.ts";
import { bboxOf, composePlacement, contains, grow, inside, refBounds, refPoint as placePoint, snapGrid, SpatialIndex, withMappedPoints } from "./layout-spatial.ts";

export const snapToGrid = (v: number, gridNm: number) => Math.round(v / gridNm) * gridNm || 0;
export const resolveGridNm = (gridUm?: number) => (gridUm && gridUm > 0 ? Math.max(1, Math.round(gridUm * 1000)) : 5);

/** Recomputes cell bbox and updates any BOUNDARY marker shape after geometry edits. */
export function withUpdatedBounds(layout: LayoutCell, shapes: LayoutRect[], extras: Partial<LayoutCell> = {}): LayoutCell {
  const nonBoundary: Box[] = shapes.filter((s) => s.layer !== "BOUNDARY");
  const merged = { ...layout, ...extras };
  for (const r of merged.refs ?? []) {
    const b = refBounds(merged, r);
    if (b) nonBoundary.push(b);
  }
  const g = layout.rules.grid && layout.rules.grid > 0 ? layout.rules.grid : 5;
  // A layout placed in a shuttle's area keeps the area's outline (the BOUNDARY the shuttle
  // checks); its box only grows when a shape leaves the area, so the checks can flag it.
  if (merged.harness) {
    const b = nonBoundary.length ? bboxOf([layout.bbox, ...nonBoundary]) : layout.bbox;
    return { ...layout, ...extras, shapes, bbox: b };
  }
  const raw = nonBoundary.length ? grow(bboxOf(nonBoundary), 2 * layout.lambda) : { x1: 0, y1: 0, x2: 0, y2: 0 };
  const bbox: Box = { x1: snapGrid(raw.x1, g), y1: snapGrid(raw.y1, g), x2: snapGrid(raw.x2, g), y2: snapGrid(raw.y2, g) };
  const hasBoundary = shapes.some((s) => s.layer === "BOUNDARY");
  const nextShapes = hasBoundary
    ? shapes.map((s) => (s.layer === "BOUNDARY" ? { ...s, ...bbox } : s))
    : shapes;
  return { ...layout, ...extras, shapes: nextShapes, bbox };
}

/** Collects device ids and owned shapes for an instance (including its matched pair partner). */
export function instanceGroup(layout: LayoutCell, instId: string, skip?: Set<string>): { dev: LayoutDevice; ids: Set<string>; owned: Set<string> } | null {
  const dev = layout.devices.find((d) => d.id === instId);
  if (!dev) return null;
  const ids = new Set<string>([dev.id]);
  if (dev.matchedWith) ids.add(dev.matchedWith);
  // A modgen moves as one: every device laid out in it.
  if (dev.modgen) for (const d of layout.devices) if (d.modgen === dev.modgen) ids.add(d.id);
  const owned = new Set<string>();
  for (const s of layout.shapes) {
    if (s.layer === "BOUNDARY") continue;
    if (s.device && ids.has(s.device)) {
      owned.add(s.id);
    } else if (!s.device && s.role !== "route" && s.role !== "user" && s.role !== "cell" && inside(s, dev.bbox)) {
      owned.add(s.id);
    }
  }
  // Wiring that joins only this instance's own terminals (a ground or supply tie: the tap to the
  // source on the rail) turns and moves with it; wiring that reaches anything else stays.
  for (const id of ownWiring(layout, owned, dev.bbox)) if (!skip?.has(id)) owned.add(id);
  return { dev, ids, owned };
}

/**
 * The route and via shapes (drawn by the router, of no device) that, connected among
 * themselves, touch only shapes in `owned` and no pin outside `bbox`.
 */
function ownWiring(layout: LayoutCell, owned: Set<string>, bbox: Box): string[] {
  const wires = layout.shapes.filter((s) => !s.device && (s.role === "route" || s.role === "via") && !owned.has(s.id));
  if (!wires.length) return [];
  const wireIds = new Set(wires.map((w) => w.id));
  const others = layout.shapes.filter((s) => s.layer !== "BOUNDARY" && !wireIds.has(s.id));
  const seedShapes = others.filter((s) => owned.has(s.id));
  const touch = (a: LayoutRect, b: LayoutRect | LayoutPin) => {
    const meet = a.x1 <= b.x2 && b.x1 <= a.x2 && a.y1 <= b.y2 && b.y1 <= a.y2;
    if (!meet) return false;
    if (a.layer === b.layer) return true;
    // A cut joins the layers it overlaps (not just touches).
    const cut = LAYER[a.layer].kind === "cut" || LAYER[b.layer].kind === "cut";
    return cut && a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2 && (!a.net || !b.net || a.net === b.net);
  };
  // A group of wires (connected among themselves, net by net) is kept only when every shape it
  // touches is owned, so only groups that touch an owned shape can be kept: walk out from those,
  // and give up on a group at its first wire that reaches anything else.
  const wireIdx = new SpatialIndex(wires);
  const othersIdx = new SpatialIndex(others);
  const pinsOut = layout.pins.filter((p) => !inside(p, bbox));
  const refBoxes = (layout.refs ?? []).filter((r) => !r.device).map((r) => refBounds(layout, r)).filter((b): b is Box => !!b);
  const ownOnly = (w: LayoutRect) =>
    othersIdx.query(w).every((o) => !touch(w, o) || owned.has(o.id)) &&
    !pinsOut.some((p) => touch(w, p)) &&
    !refBoxes.some((b) => w.x1 < b.x2 && b.x1 < w.x2 && w.y1 < b.y2 && b.y1 < w.y2);
  const order = new Map<LayoutRect, number>();
  wires.forEach((w, i) => order.set(w, i));
  // Every wire walked: a kept group is a whole group, so reaching a wire walked before means
  // reaching a group already given up on.
  const seen = new Set<LayoutRect>();
  const kept: LayoutRect[][] = [];
  for (const o of seedShapes) {
    for (const start of wireIdx.query(o)) {
      if (seen.has(start) || !touch(start, o)) continue;
      seen.add(start);
      const group = [start];
      const inGroup = new Set(group);
      let ok = ownOnly(start);
      for (let k = 0; ok && k < group.length; k++) {
        const w = group[k];
        for (const v of wireIdx.query(w)) {
          if (v.net !== w.net || !touch(w, v)) continue;
          if (seen.has(v)) {
            if (!inGroup.has(v)) ok = false;
            continue;
          }
          seen.add(v);
          inGroup.add(v);
          group.push(v);
          if (!ownOnly(v)) { ok = false; break; }
        }
      }
      if (ok) kept.push(group.sort((a, b) => order.get(a)! - order.get(b)!));
    }
  }
  // In the order of the layout's shapes: groups by their first wire, wires within a group.
  kept.sort((a, b) => order.get(a[0])! - order.get(b[0])!);
  return kept.flatMap((g) => g.map((w) => w.id));
}

/**
 * The placements of fixed foundry cells that belong to the instance (`ref.device`), carried
 * through the same move, turn or mirror as its shapes (`outer`, a placement of the whole
 * instance). Undefined when the instance places none.
 */
function carryRefs(layout: LayoutCell, ids: Set<string>, outer: { x: number; y: number; rot: RefRotation; mirror?: boolean }): { refs: LayoutRef[] } | Record<string, never> {
  if (!layout.refs?.some((r) => r.device && ids.has(r.device))) return {};
  return {
    refs: layout.refs.map((r) => {
      if (!r.device || !ids.has(r.device)) return r;
      const { mirror: _m, ...rest } = r;
      return { ...rest, ...composePlacement(outer, r) };
    }),
  };
}

/** Throws, saying why and what to do instead, when one of these placements is a foundry cell that may not be turned a quarter. */
export function refuseQuarterTurn(layout: LayoutCell, refs: LayoutRef[]): void {
  for (const r of refs) {
    const f = layout.library?.[r.cell]?.foundry;
    if (f?.upright) throw new Error(`${r.device ?? r.id} is the foundry's cell ${f.structure}, which cannot be turned a quarter: ${f.upright} Mirror it instead (mirrored both ways it is turned a half).`);
  }
}

/** A clockwise turn by `turns` quarters about (px, py), as a placement. */
function turnAbout(px: number, py: number, turns: number): { x: number; y: number; rot: RefRotation } {
  const rot = ((360 - 90 * turns) % 360) as RefRotation;
  const o = placePoint({ x: 0, y: 0, rot }, px, py);
  return { x: px - o.x, y: py - o.y, rot };
}

function normBox(x1: number, y1: number, x2: number, y2: number): Box {
  return { x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2) };
}

/**
 * Translates a layout instance (its shapes, pins, labels, terminals and bbox) by `(dx, dy)` nm,
 * snapped to the PDK grid (`gridUm`, default 0.005 µm = 5 nm), with the wiring that joins only its
 * own terminals (its rail tie), except shapes in `skip` (already moved). Pure: returns a new `LayoutCell`.
 */
export function moveLayoutInstance(
  layout: LayoutCell,
  instId: string,
  dx: number,
  dy: number,
  opts: { gridUm?: number; skip?: Set<string> } = {},
): LayoutCell {
  const grp = instanceGroup(layout, instId, opts.skip);
  if (!grp) return layout;
  const gridNm = resolveGridNm(opts.gridUm);
  const sdx = snapToGrid(dx, gridNm);
  const sdy = snapToGrid(dy, gridNm);
  if (sdx === 0 && sdy === 0) return layout;
  const { dev, ids, owned } = grp;
  const mvBox = (b: Box): Box => ({ x1: b.x1 + sdx, y1: b.y1 + sdy, x2: b.x2 + sdx, y2: b.y2 + sdy });

  const shapes = layout.shapes.map((s) => (owned.has(s.id) ? withMappedPoints(s, mvBox(s), (x, y) => ({ x: x + sdx, y: y + sdy })) : s));
  const labels = layout.labels.map((l) => (contains(dev.bbox, l.x, l.y) ? { ...l, x: l.x + sdx, y: l.y + sdy } : l));
  const pins = layout.pins.map((p) => (inside(p, dev.bbox) ? { ...p, ...mvBox(p) } : p));
  const terminals = layout.terminals.map((t) => (ids.has(t.device) ? { ...t, x: t.x + sdx, y: t.y + sdy } : t));
  const devices = layout.devices.map((d) => (ids.has(d.id) ? { ...d, bbox: mvBox(d.bbox) } : d));
  return withUpdatedBounds(layout, shapes, { labels, pins, terminals, devices, ...carryRefs(layout, ids, { x: sdx, y: sdy, rot: 0 }) });
}

/**
 * Rotates a layout instance by `90° × turns` clockwise around its grid-snapped center.
 * Preserves all widths, spacings and enclosures exactly on grid.
 */
export function rotateLayoutInstance(
  layout: LayoutCell,
  instId: string,
  opts: { turns?: 1 | 2 | 3; gridUm?: number } = {},
): LayoutCell {
  const grp = instanceGroup(layout, instId);
  if (!grp) return layout;
  const turns = opts.turns ?? 1;
  const gridNm = resolveGridNm(opts.gridUm);
  const { dev, ids, owned } = grp;
  if (turns % 2) refuseQuarterTurn(layout, (layout.refs ?? []).filter((r) => r.device && ids.has(r.device)));
  const px = snapToGrid((dev.bbox.x1 + dev.bbox.x2) / 2, gridNm);
  const py = snapToGrid((dev.bbox.y1 + dev.bbox.y2) / 2, gridNm);
  const rotPt = (x: number, y: number): { x: number; y: number } => {
    let rx = x - px, ry = y - py;
    for (let k = 0; k < turns; k++) {
      const nx = ry;
      const ny = -rx;
      rx = nx;
      ry = ny;
    }
    return { x: snapToGrid(px + rx, gridNm), y: snapToGrid(py + ry, gridNm) };
  };
  const rotBox = (b: Box): Box => {
    const a = rotPt(b.x1, b.y1);
    const c = rotPt(b.x2, b.y2);
    return normBox(a.x, a.y, c.x, c.y);
  };

  const shapes = layout.shapes.map((s) => (owned.has(s.id) ? withMappedPoints(s, rotBox(s), rotPt) : s));
  const labels = layout.labels.map((l) => {
    if (!contains(dev.bbox, l.x, l.y)) return l;
    const p = rotPt(l.x, l.y);
    return { ...l, x: p.x, y: p.y };
  });
  const pins = layout.pins.map((p) => (inside(p, dev.bbox) ? { ...p, ...rotBox(p) } : p));
  const terminals = layout.terminals.map((t) => {
    if (!ids.has(t.device)) return t;
    const p = rotPt(t.x, t.y);
    return { ...t, x: p.x, y: p.y };
  });
  const devices = layout.devices.map((d) => (ids.has(d.id) ? { ...d, bbox: rotBox(d.bbox) } : d));
  return withUpdatedBounds(layout, shapes, { labels, pins, terminals, devices, ...carryRefs(layout, ids, turnAbout(px, py, turns)) });
}

/**
 * Mirrors a layout instance across its grid-snapped center axis (`"x"` mirrors left↔right, `"y"` mirrors top↔bottom).
 */
export function flipLayoutInstance(
  layout: LayoutCell,
  instId: string,
  axis: "x" | "y",
  opts: { gridUm?: number } = {},
): LayoutCell {
  const grp = instanceGroup(layout, instId);
  if (!grp) return layout;
  const gridNm = resolveGridNm(opts.gridUm);
  const { dev, ids, owned } = grp;
  const sumX = snapToGrid(dev.bbox.x1 + dev.bbox.x2, gridNm);
  const sumY = snapToGrid(dev.bbox.y1 + dev.bbox.y2, gridNm);
  const flipPt = (x: number, y: number) =>
    axis === "x"
      ? { x: snapToGrid(sumX - x, gridNm), y }
      : { x, y: snapToGrid(sumY - y, gridNm) };
  const flipBox = (b: Box): Box => {
    const a = flipPt(b.x1, b.y1);
    const c = flipPt(b.x2, b.y2);
    return normBox(a.x, a.y, c.x, c.y);
  };

  const shapes = layout.shapes.map((s) => (owned.has(s.id) ? withMappedPoints(s, flipBox(s), flipPt) : s));
  const labels = layout.labels.map((l) => {
    if (!contains(dev.bbox, l.x, l.y)) return l;
    const p = flipPt(l.x, l.y);
    return { ...l, x: p.x, y: p.y };
  });
  const pins = layout.pins.map((p) => (inside(p, dev.bbox) ? { ...p, ...flipBox(p) } : p));
  const terminals = layout.terminals.map((t) => {
    if (!ids.has(t.device)) return t;
    const p = flipPt(t.x, t.y);
    return { ...t, x: p.x, y: p.y };
  });
  const devices = layout.devices.map((d) => (ids.has(d.id) ? { ...d, bbox: flipBox(d.bbox) } : d));
  // Left-right is a mirror about x turned half way; top-bottom is the mirror alone.
  const mirror = axis === "x" ? { x: sumX, y: 0, rot: 180 as RefRotation, mirror: true } : { x: 0, y: sumY, rot: 0 as RefRotation, mirror: true };
  return withUpdatedBounds(layout, shapes, { labels, pins, terminals, devices, ...carryRefs(layout, ids, mirror) });
}

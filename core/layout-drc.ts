// Built-in DRC engine: width, spacing (corner to corner too), notches inside one piece of metal, cut-size,
// off-grid, enclosure, tap distance, device well spacing, area, spacing between layers, spacing to wide
// wires and the process antenna, all from the package's rules.
// Pure: PDK-agnostic.

import {
  CUT_LINKS,
  DEFAULT_ANTENNA_RATIO,
  LAYER,
  LAYERS,
  METAL_STACK,
  tapDistanceFor,
  type AntennaRule,
  type Box,
  type DrcRules,
  type LayerName,
  type LayoutCell,
  type LayoutPin,
  type LayoutRect,
} from "./layout-types.ts";
import {
  SpatialIndex,
  UnionFind,
  bboxOf,
  contains,
  covered,
  cx,
  cy,
  flattenLayout,
  rectilinearView,
  refBoxOf,
  grow,
  inside,
  isManhattan,
  overlaps,
  pointInPolygon,
  sourceShapeId,
  subtract,
  touches,
  unionArea,
} from "./layout-spatial.ts";
import { boxOutline, deepInside, outlineDistance, outlineNotchGaps, outlineWidthGaps, type OutlineGap } from "./layout-drc-poly.ts";

export interface DrcViolation {
  id: string;
  rule: "width" | "spacing" | "notch" | "enclosure" | "area" | "tap-distance" | "off-grid" | "cut-size" | "keepout" | "layer-spacing" | "wide-spacing" | "antenna" | "pin";
  layer: LayerName;
  bbox: Box;
  /** Measured and required values (nm, or nm^2 for area). */
  value: number;
  required: number;
  shapes: string[];
  message: string;
  fix: string;
}

const um = (nm: number) => `${(nm / 1000).toFixed(3).replace(/\.?0+$/, "")} µm`;

function isPmosDiff(d: LayoutRect, polys: SpatialIndex<LayoutRect>, pimps: SpatialIndex<LayoutRect>): boolean {
  if (!pimps.query(d).some((p) => contains(p, cx(d), cy(d)))) return false;
  return polys.query(d).some((p) => overlaps(p, d));
}

function pushMap<K, V>(map: Map<K, V[]>, key: K, val: V) {
  const list = map.get(key);
  if (list) list.push(val);
  else map.set(key, [val]);
}

/**
 * Checks manufacturing grid alignment, exact cut sizes, minimum width, spacing (between shapes
 * of different nets, and between cuts), same-net notches, enclosure, latch-up tap distance,
 * device well spacing, and minimum island area. With `region`, only shapes near it are checked.
 */
export function runDrc(layout: LayoutCell, rules: DrcRules = layout.rules, opts: { region?: Box; limit?: number; skipAntenna?: boolean } = {}): DrcViolation[] {
  const unflattened = layout;
  const flat = flattenLayout(unflattened);
  // 45° polygons are checked as the rectangles inscribed in them.
  layout = rectilinearView(flat);
  const out: DrcViolation[] = [];
  const limit = opts.limit ?? 5000;
  const region = opts.region;
  const inRegion = (s: Box) => !region || overlaps(grow(region, rules.lambda * 10), s) || touches(region, s);
  // A fixed foundry cell is checked by its keep-out only: the shapes inside it are the
  // foundry's, and its pins (pieces of its metal) only cover the vias that land on them.
  // An RF keep-out on a marker layer (an inductor's fill exclusion) only blocks dummy fill.
  const keepouts = layout.shapes.filter((s) => s.role === "keepout" && LAYER[s.layer].kind !== "marker");
  const all = layout.shapes.filter((s) => s.layer !== "BOUNDARY" && s.role !== "keepout");
  // A pin is the foundry's own metal only where a keep-out of the same cell covers it; a shape
  // marked "pin" anywhere else is checked like any other shape.
  const ownerOf = (s: LayoutRect) => (s.id.includes("/") ? s.id.slice(0, s.id.lastIndexOf("/")) : "");
  const keepoutIx = new SpatialIndex(keepouts);
  const keepoutOf = new Map<LayoutRect, LayoutRect>();
  for (const s of layout.shapes) {
    if (s.role !== "pin") continue;
    const k = keepoutIx.query(s).find((k) => k.layer === s.layer && ownerOf(k) === ownerOf(s) && s.x1 >= k.x1 && s.x2 <= k.x2 && s.y1 >= k.y1 && s.y2 <= k.y2);
    if (k) keepoutOf.set(s, k);
  }
  const isPin = (s: LayoutRect) => keepoutOf.has(s);
  const byLayer = new Map<LayerName, LayoutRect[]>();
  for (const s of all) pushMap(byLayer, s.layer, s);
  const index = new Map<LayerName, SpatialIndex<LayoutRect>>();
  const idx = (l: LayerName) => {
    let ix = index.get(l);
    if (!ix) {
      ix = new SpatialIndex(byLayer.get(l) ?? []);
      index.set(l, ix);
    }
    return ix;
  };
  let n = 0;
  const push = (v: Omit<DrcViolation, "id">) => {
    if (out.length < limit) out.push({ id: `drc${++n}`, ...v });
  };
  // A slanted polygon (a 45° wire, an octagonal coil) is seen here as the slabs inscribed in it,
  // ids "<id>~k": narrower than the wire and stepping along its slanted edges. Its width and its
  // own notches are measured on its outline instead, and its spacing to other shapes between
  // the outlines (`core/layout-drc-poly.ts`).
  const outlines = new Map<string, LayoutRect>();
  for (const s of flat.shapes) if (s.points && s.points.length >= 3 && !isManhattan(s.points) && s.layer !== "BOUNDARY" && s.role !== "keepout") outlines.set(s.id, s);
  const sourceOf = (s: LayoutRect) => (s.id.includes("~") ? sourceShapeId(s.id) : s.id);
  const slanted = (s: LayoutRect) => outlines.size > 0 && s.id.includes("~") && outlines.has(sourceShapeId(s.id));
  const outlineOf = (s: LayoutRect) => (slanted(s) ? outlines.get(sourceShapeId(s.id))!.points! : boxOutline(s));
  const gapBoxOf = (g: OutlineGap): Box => ({ x1: Math.floor(Math.min(g.p[0], g.q[0])), y1: Math.floor(Math.min(g.p[1], g.q[1])), x2: Math.ceil(Math.max(g.p[0], g.q[0])), y2: Math.ceil(Math.max(g.p[1], g.q[1])) });
  /**
   * A point lies deep inside another shape of the layer (not a piece of `src`): the edge it is on
   * is not an edge of the merged metal there (a via landing's corner inside the wire it ends).
   */
  const buried = (layer: LayerName, x: number, y: number, src: string[]) =>
    idx(layer)
      .query({ x1: x - 1, y1: y - 1, x2: x + 1, y2: y + 1 })
      .some((o) => !src.includes(sourceOf(o)) && (slanted(o) ? deepInside(x, y, outlines.get(sourceOf(o))!.points!) : o.x1 < x - 0.5 && o.x2 > x + 0.5 && o.y1 < y - 0.5 && o.y2 > y + 0.5));
  /** Another shape of the layer (not a piece of `src`) holds the middle of the gap: the merged metal is not narrow, or the gap is filled, there. */
  const gapFilled = (layer: LayerName, g: OutlineGap, src: string[]) => {
    const mx = (g.p[0] + g.q[0]) / 2, my = (g.p[1] + g.q[1]) / 2;
    return idx(layer)
      .query({ x1: mx - 1, y1: my - 1, x2: mx + 1, y2: my + 1 })
      .some((o) => !src.includes(sourceOf(o)) && o.x1 < mx && o.x2 > mx && o.y1 < my && o.y2 > my);
  };

  // off-grid check
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const step = grid;
  const offMod = (v: number) => {
    const r = Math.abs(v % grid);
    return r === 0 ? 0 : Math.min(r, grid - r);
  };
  if (grid > 1) {
    for (const s of all) {
      if (!inRegion(s) || isPin(s)) continue;
      const rems = [offMod(s.x1), offMod(s.y1), offMod(s.x2), offMod(s.y2)].filter((r) => r > 0);
      if (!rems.length) continue;
      const err = Math.min(...rems);
      push({
        rule: "off-grid",
        layer: s.layer,
        bbox: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 },
        value: err,
        required: grid,
        shapes: [s.id],
        message: `${LAYER[s.layer].label} shape has coordinates off the ${grid} nm manufacturing grid.`,
        fix: `Snap all four edges of this ${LAYER[s.layer].label.toLowerCase()} shape to the ${grid} nm grid.`,
      });
    }
  }

  // exact cut-size check
  const cutSizeLayers = new Set(Object.keys(rules.cutSize ?? {}) as LayerName[]);
  for (const [layer, exact] of Object.entries(rules.cutSize ?? {}) as [LayerName, number][]) {
    for (const s of byLayer.get(layer) ?? []) {
      if (!inRegion(s)) continue;
      const w = s.x2 - s.x1, h = s.y2 - s.y1;
      if (w === exact && h === exact) continue;
      if ((rules.cutSlots?.[layer] ?? []).some(([a, b]) => (w === a && h === b) || (w === b && h === a))) continue;
      const measured = w !== exact && h !== exact ? Math.min(w, h) : w !== exact ? w : h;
      push({
        rule: "cut-size",
        layer,
        bbox: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 },
        value: measured,
        required: exact,
        shapes: [s.id],
        message: `${LAYER[layer].label} cut is ${um(w)} × ${um(h)}; the foundry requires exact ${um(exact)} × ${um(exact)}.`,
        fix: `Resize this ${LAYER[layer].label.toLowerCase()} cut to exactly ${um(exact)} × ${um(exact)}.`,
      });
    }
  }

  // width
  for (const [layer, min] of Object.entries(rules.minWidth) as [LayerName, number][]) {
    if (cutSizeLayers.has(layer)) continue;
    for (const s of byLayer.get(layer) ?? []) {
      if (!inRegion(s) || isPin(s) || slanted(s)) continue;
      const w = Math.min(s.x2 - s.x1, s.y2 - s.y1);
      if (w >= min) continue;
      // a narrow sliver fully inside wider same-layer shapes is not a violation
      const others = idx(layer).query(s).filter((o) => o !== s && Math.min(o.x2 - o.x1, o.y2 - o.y1) >= min);
      if (covered(s, others)) continue;
      // nor is a piece of a wider polygon (a LEF pin's stub cut where it meets its rail): the metal
      // around it holds a box `min` across its narrow side, so the merged shape is wide enough there
      if (wideThrough(s, min, idx(layer).query(grow(s, min)).filter((o) => o !== s))) continue;
      push({
        rule: "width",
        layer,
        bbox: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 },
        value: w,
        required: min,
        shapes: [s.id],
        message: `${LAYER[layer].label} is ${um(w)} wide; the minimum is ${um(min)}.`,
        fix: `Widen this ${LAYER[layer].label.toLowerCase()} shape to at least ${um(min)}.`,
      });
    }
    // A slanted polygon: its width across its inside, perpendicular to a 45° edge.
    for (const o of outlines.values()) {
      if (o.layer !== layer || !inRegion(o)) continue;
      for (const g of outlineWidthGaps(o.points!, min)) {
        if (g.d >= min - 0.5 || gapFilled(layer, g, [o.id])) continue;
        const w = Math.round(g.d);
        push({
          rule: "width",
          layer,
          bbox: gapBoxOf(g),
          value: w,
          required: min,
          shapes: [o.id],
          message: `${LAYER[layer].label} is ${um(w)} wide here (measured across the slanted wire); the minimum is ${um(min)}.`,
          fix: `Widen this ${LAYER[layer].label.toLowerCase()} wire to at least ${um(min)} across.`,
        });
      }
    }
  }

  // N-well connected islands (reused by deviceWellSpacing and tap-distance)
  const wells = byLayer.get("NWELL") ?? [];
  const wix = idx("NWELL");
  const wuf = new UnionFind();
  const wid = new Map<LayoutRect, number>();
  for (const w of wells) wid.set(w, wuf.make());
  for (const a of wells) for (const b of wix.query(a)) if (a !== b && touches(a, b)) wuf.union(wid.get(a)!, wid.get(b)!);
  const wellOf = (s: Box) => {
    const w = wix.query(s).find((o) => contains(o, cx(s), cy(s)));
    return w ? wuf.find(wid.get(w)!) : -1;
  };
  const wellSpacingReq = new Map<number, number>();
  if (rules.deviceWellSpacing && Object.keys(rules.deviceWellSpacing).length) {
    for (const dev of layout.devices) {
      const req = rules.deviceWellSpacing[dev.device];
      if (req === undefined) continue;
      for (const w of wix.query(dev.bbox)) {
        if (!overlaps(w, dev.bbox)) continue;
        const r = wuf.find(wid.get(w)!);
        wellSpacingReq.set(r, Math.max(wellSpacingReq.get(r) ?? 0, req));
      }
    }
  }

  // spacing & same-net notch
  const cutLayers = new Set(LAYERS.filter((l) => l.kind === "cut").map((l) => l.name));
  const extraWellReach = wellSpacingReq.size ? Math.max(...wellSpacingReq.values()) : 0;
  for (const [layer, min] of Object.entries(rules.minSpacing) as [LayerName, number][]) {
    const list = byLayer.get(layer) ?? [];
    const ix = idx(layer);
    const seen = new Set<string>();
    const island = new UnionFind();
    const isl = new Map<LayoutRect, number>();
    if (!cutLayers.has(layer)) {
      if (layer === "NWELL") {
        for (const s of list) isl.set(s, wid.get(s)!);
      } else {
        for (const s of list) isl.set(s, island.make());
        for (const a of list) for (const b of ix.query(a)) if (a !== b && touches(a, b)) island.union(isl.get(a)!, isl.get(b)!);
        // The slabs of one slanted polygon are one piece of metal, touching or not.
        const first = new Map<string, number>();
        for (const s of list) {
          if (!slanted(s)) continue;
          const src = sourceOf(s), at = first.get(src);
          if (at === undefined) first.set(src, isl.get(s)!);
          else island.union(at, isl.get(s)!);
        }
      }
    }
    const queryDist = layer === "NWELL" ? Math.max(min, extraWellReach) : min;
    // A slab lies inside its polygon by up to a slab's height: look that much further from one.
    const slabReach = Math.max(2 * rules.lambda, rules.minWidth[layer] ?? 0);
    const outlinePairs = new Set<string>();
    for (const a of list) {
      if (!inRegion(a)) continue;
      const islA = !cutLayers.has(layer) ? (layer === "NWELL" ? wuf.find(isl.get(a)!) : island.find(isl.get(a)!)) : -1;
      for (const b of ix.query(grow(a, queryDist + (slanted(a) ? slabReach : 0)))) {
        if (a === b) continue;
        if (slanted(a) || slanted(b)) {
          // Measured between the drawn outlines, once per pair of shapes; a polygon's notches
          // with itself are checked on its outline below.
          const sa = sourceOf(a), sb = sourceOf(b);
          if (sa === sb) continue;
          const pairKey = sa < sb ? `${sa}|${sb}` : `${sb}|${sa}`;
          if (outlinePairs.has(pairKey)) continue;
          outlinePairs.add(pairKey);
          if (isPin(a) || isPin(b)) continue;
          const g = outlineDistance(outlineOf(a), outlineOf(b));
          if (g.d <= 0 || g.d >= min - 0.5 || gapFilled(layer, g, [sa, sb]) || buried(layer, g.p[0], g.p[1], [sa]) || buried(layer, g.q[0], g.q[1], [sb])) continue;
          const islB = cutLayers.has(layer) ? -2 : layer === "NWELL" ? wuf.find(isl.get(b)!) : island.find(isl.get(b)!);
          const sameIsland = !cutLayers.has(layer) && islA === islB;
          const sameNet = !cutLayers.has(layer) && ((a.net !== undefined && a.net === b.net) || sameIsland);
          const d = Math.round(g.d);
          const nets = a.net !== undefined && b.net !== undefined && a.net !== b.net ? ` (nets ${a.net} and ${b.net})` : "";
          push({
            rule: sameIsland ? "notch" : "spacing",
            layer,
            bbox: gapBoxOf(g),
            value: d,
            required: min,
            shapes: [sa, sb],
            message: sameIsland ? `${LAYER[layer].label} shapes on net ${a.net ?? b.net ?? "?"} have a ${um(d)} notch/gap; the minimum is ${um(min)}.` : `${LAYER[layer].label} shapes${sameNet ? ` on net ${a.net}` : ""} are ${um(d)} apart${nets}; the minimum is ${um(min)}.`,
            fix: sameIsland ? `Widen the gap to at least ${um(min)}, or fill the notch between them.` : `Move them apart by ${um(Math.ceil(min - g.d))} more${sameNet ? ", or join them with an overlap" : ", or merge them if they are the same net"}.`,
          });
          continue;
        }
        // A foundry pin is checked only against our shapes of another net that stay out of its
        // cell's keep-out (the keep-out check reports the ones inside it).
        if (isPin(a) || isPin(b)) {
          const [pin, other] = isPin(a) ? [a, b] : [b, a];
          if (isPin(other) || other.net === undefined || other.net === pin.net || overlaps(other, keepoutOf.get(pin)!)) continue;
        }
        const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (touches(a, b) || overlaps(a, b)) continue;
        const islB = !cutLayers.has(layer) ? (layer === "NWELL" ? wuf.find(isl.get(b)!) : island.find(isl.get(b)!)) : -2;
        const sameIsland = !cutLayers.has(layer) && islA === islB;

        const req = layer === "NWELL" ? Math.max(min, wellSpacingReq.get(islA) ?? 0, wellSpacingReq.get(islB) ?? 0) : min;
        const dx = Math.max(0, Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2));
        const dy = Math.max(0, Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2));
        const d = Math.hypot(dx, dy);
        if (d >= req) continue;
        const gapBox: Box = {
          x1: Math.min(a.x2, b.x2, Math.max(a.x1, b.x1)),
          y1: Math.min(a.y2, b.y2, Math.max(a.y1, b.y1)),
          x2: Math.max(a.x1, b.x1, Math.min(a.x2, b.x2)),
          y2: Math.max(a.y1, b.y1, Math.min(a.y2, b.y2)),
        };

        const isWellDeviceSpacing = layer === "NWELL" && (wellSpacingReq.has(islA) || wellSpacingReq.has(islB)) && req > min;
        const sameNet = !cutLayers.has(layer) && ((a.net !== undefined && a.net === b.net) || sameIsland) && !isWellDeviceSpacing;
        if (sameNet) {
          // Two parts of one piece of metal: a notch only where they face each other across a slit
          // no same-layer shape fills (a U or a comb); corner to corner inside one piece is its outline.
          // The slabs a 45° polygon is checked as (ids "<id>~k") step along its slanted edge: those
          // steps are not slits.
          if (sameIsland && (dx > 0 && dy > 0 || gapBox.x2 <= gapBox.x1 || gapBox.y2 <= gapBox.y1 || a.id.includes("~") || b.id.includes("~"))) continue;
          if (gapBox.x2 > gapBox.x1 && gapBox.y2 > gapBox.y1) {
            const fill = ix.query(gapBox);
            if (covered(gapBox, fill)) continue;
            // A slit that other shapes partly fill: measure what is left of it.
            if (sameIsland) {
              let rest: Box[] = [gapBox];
              for (const f of fill) rest = rest.flatMap((r) => subtract(r, f));
              const open = rest.filter((r) => r.x2 > r.x1 && r.y2 > r.y1 && (dx > 0 ? r.x1 === gapBox.x1 && r.x2 === gapBox.x2 : r.y1 === gapBox.y1 && r.y2 === gapBox.y2));
              if (!open.length) continue;
            }
          }
          // Separate pieces of one net corner to corner: the foundry measures that as spacing.
          if (dx > 0 && dy > 0) {
            push({
              rule: "spacing",
              layer,
              bbox: gapBox,
              value: Math.round(d),
              required: req,
              shapes: [a.id, b.id],
              message: `${LAYER[layer].label} shapes on net ${a.net ?? "?"} are ${um(Math.round(d))} apart corner to corner; the minimum is ${um(req)}.`,
              fix: `Move them apart by ${um(Math.ceil(req - d))} more, or join them with an overlap.`,
            });
            continue;
          }
          push({
            rule: "notch",
            layer,
            bbox: gapBox,
            value: Math.round(d),
            required: req,
            shapes: [a.id, b.id],
            message: `${LAYER[layer].label} shapes on net ${a.net ?? b.net ?? "?"} have a ${um(Math.round(d))} notch/gap; the minimum is ${um(req)}.`,
            fix: `Widen the gap to at least ${um(req)}, or fill the notch between them.`,
          });
          continue;
        }
        const nets = a.net !== undefined && b.net !== undefined && a.net !== b.net ? ` (nets ${a.net} and ${b.net})` : "";
        const extraNote = isWellDeviceSpacing ? " for a high-voltage well" : "";
        push({
          rule: "spacing",
          layer,
          bbox: gapBox,
          value: Math.round(d),
          required: req,
          shapes: [a.id, b.id],
          message: `${LAYER[layer].label} shapes are ${um(Math.round(d))} apart${nets}${extraNote}; the minimum is ${um(req)}.`,
          fix: `Move them apart by ${um(Math.ceil(req - d))} more${cutLayers.has(layer) ? "" : ", or merge them if they are the same net"}.`,
        });
      }
    }
    // A slanted polygon's notches with itself: gaps outside it between two of its own edges.
    if (!cutLayers.has(layer)) {
      for (const o of outlines.values()) {
        if (o.layer !== layer || !inRegion(o)) continue;
        for (const g of outlineNotchGaps(o.points!, min)) {
          if (g.d >= min - 0.5 || gapFilled(layer, g, [o.id])) continue;
          const d = Math.round(g.d);
          push({
            rule: "notch",
            layer,
            bbox: gapBoxOf(g),
            value: d,
            required: min,
            shapes: [o.id],
            message: `${LAYER[layer].label} shape on net ${o.net ?? "?"} has a ${um(d)} notch/gap; the minimum is ${um(min)}.`,
            fix: `Widen the gap to at least ${um(min)}, or fill the notch.`,
          });
        }
      }
    }
  }

  // enclosure
  const polys = idx("POLY"), pimps = idx("PIMP");
  const isTie = (s: LayoutRect) => (s.layer === "DIFF" ? s.role === "tap" || s.role === "guard" : idx("DIFF").query(s).some((d) => (d.role === "tap" || d.role === "guard") && overlaps(d, s)));
  for (const rule of rules.minEnclosure) {
    for (const s of byLayer.get(rule.inner) ?? []) {
      // Dummy fill follows the foundry's fill rules (package `density.fill`), not device enclosures.
      if (!inRegion(s) || s.role === "fill" || isPin(s)) continue;
      if (rule.only === "pmos" && !isPmosDiff(s, polys, pimps)) continue;
      if (rule.only === "tap" && !isTie(s)) continue;
      if (rule.except === "tap" && isTie(s)) continue;
      if (rule.where && !idx(rule.where).query(s).some((o) => overlaps(o, s))) continue;
      const ends = rule.ends ?? rule.value;
      const reach = Math.max(rule.value, ends);
      const cover = rule.outer.flatMap((l) => idx(l).query(grow(s, reach)));
      if (rule.bareIn && !cover.some((o) => overlaps(o, s)) && idx(rule.bareIn).query(s).some((m) => inside(s, m))) continue;
      const wide = (ex: number, ey: number): Box => ({ x1: s.x1 - ex, y1: s.y1 - ey, x2: s.x2 + ex, y2: s.y2 + ey });
      const outerNames = rule.outer.map((l) => LAYER[l].label.toLowerCase()).join(" or ");
      if (!covered(grow(s, rule.value), cover)) {
        let got = 0;
        for (let e = rule.value - step; e >= 0; e -= step) if (covered(grow(s, e), cover)) { got = e; break; }
        push({
          rule: "enclosure",
          layer: rule.inner,
          bbox: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 },
          value: got,
          required: rule.value,
          shapes: [s.id],
          message: `${rule.note}: ${LAYER[rule.inner].label} needs ${um(rule.value)} of ${outerNames} around it${covered(s, cover) ? ` (has ${um(got)})` : " (it is not covered)"}.`,
          fix: `Extend the ${outerNames} so it reaches ${um(rule.value)} beyond every edge of this ${LAYER[rule.inner].label.toLowerCase()}.`,
        });
      } else if (ends > rule.value && !covered(wide(ends, rule.value), cover) && !covered(wide(rule.value, ends), cover)) {
        push({
          rule: "enclosure",
          layer: rule.inner,
          bbox: { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 },
          value: rule.value,
          required: ends,
          shapes: [s.id],
          message: `${rule.note}: ${LAYER[rule.inner].label} needs ${um(ends)} of ${outerNames} on two opposite sides (${um(rule.value)} on the others).`,
          fix: `Extend the ${outerNames} to ${um(ends)} past this ${LAYER[rule.inner].label.toLowerCase()} on its left and right, or above and below it.`,
        });
      }
    }
  }

  // latch-up: every device diffusion within reach of a tie of its own well (or of the substrate)
  if (rules.tapDistance?.length) {
    const diffs = byLayer.get("DIFF") ?? [];
    const cuts = idx("CONT");
    const nimps = idx("NIMP"), pimps = idx("PIMP");
    const m1List = byLayer.get("MET1") ?? [];
    const m1Idx = idx("MET1");
    const tapDiffs = diffs.filter(isTie);
    const tapDiffIdx = new SpatialIndex(tapDiffs);
    // A tap's MET1 must be electrically connected (not a floating orphan): trace MET1 islands and
    // check whether they touch a pin, label, VIA1, or non-tap CONT (using SpatialIndex so DRC stays O(N)).
    const m1Uf = new UnionFind();
    const m1Id = new Map<LayoutRect, number>();
    for (const m of m1List) m1Id.set(m, m1Uf.make());
    for (const a of m1List) for (const b of m1Idx.query(a)) if (a !== b && touches(a, b)) m1Uf.union(m1Id.get(a)!, m1Id.get(b)!);
    const connectedM1Roots = new Set<number>();
    const markM1 = (box: Box, pred: (m: LayoutRect) => boolean) => {
      for (const m of m1Idx.query(box)) if (pred(m)) connectedM1Roots.add(m1Uf.find(m1Id.get(m)!));
    };
    for (const p of layout.pins) if (p.layer === "MET1") markM1(p, (m) => overlaps(p, m));
    for (const l of layout.labels) if (l.layer === "MET1") markM1({ x1: l.x, y1: l.y, x2: l.x, y2: l.y }, (m) => contains(m, l.x, l.y));
    for (const v of byLayer.get("VIA1") ?? []) markM1(v, (m) => overlaps(v, m));
    for (const c of byLayer.get("CONT") ?? []) {
      // Tap contacts often carry role === "contact", so check geometric overlap with tap DIFF too.
      if (isTie(c) || tapDiffIdx.query(c).some((d) => overlaps(c, d))) continue;
      markM1(c, (m) => overlaps(c, m));
    }
    const usesNimp = rules.minWidth.NIMP !== undefined || rules.minEnclosure.some((e) => e.outer.includes("NIMP"));
    const tieCuts: (Box & { well: number })[] = [];
    for (const d of diffs) {
      if (!isTie(d)) continue;
      const w = wellOf(d);
      // Implant polarity: N-well taps require NIMP (when the process has an NIMP layer) and no PIMP;
      // substrate taps require PIMP and no NIMP.
      const hasRightImplant = w >= 0
        ? (!usesNimp || covered(d, nimps.query(d))) && !pimps.query(d).some((p) => overlaps(p, d))
        : covered(d, pimps.query(d)) && !nimps.query(d).some((n) => overlaps(n, d));
      if (!hasRightImplant) continue;
      for (const c of cuts.query(d)) {
        if (!overlaps(c, d)) continue;
        // Electrical connectivity: the contact must land on a connected MET1 shape.
        const onConnectedM1 = m1Idx.query(c).some((m) => overlaps(m, c) && connectedM1Roots.has(m1Uf.find(m1Id.get(m)!)));
        if (!onConnectedM1) continue;
        tieCuts.push({ x1: c.x1, y1: c.y1, x2: c.x2, y2: c.y2, well: w });
      }
    }
    const tix = new SpatialIndex(tieCuts);
    const deviceOf = new Map(layout.devices.map((d) => [d.id, d]));
    for (const s of diffs) {
      // Dummy fill crossed by poly fill is not a device diffusion.
      if (!inRegion(s) || isTie(s) || s.role === "fill" || s.role === "keepout") continue;
      const owner = s.device ? deviceOf.get(s.device) : undefined;
      if (!owner && s.role !== "channel" && s.role !== "sd" && !polys.query(s).some((p) => overlaps(p, s))) continue;
      const well = wellOf(s);
      // Majority-carrier diffusion (P+ in P-substrate, N+ in N-well) is not a latch-up victim.
      if (well >= 0 ? (!pimps.query(s).some((p) => overlaps(p, s)) && nimps.query(s).some((n) => overlaps(n, s))) : (!nimps.query(s).some((n) => overlaps(n, s)) && pimps.query(s).some((p) => overlaps(p, s)))) continue;
      const tie = well >= 0 ? "well" : "substrate";
      const rule = tapDistanceFor(rules, tie, owner?.device);
      if (!rule) continue;
      const near = tix.query(grow(s, rule.value)).filter((c) => c.well === well);
      let rest: Box[] = [s];
      for (const c of near) rest = rest.flatMap((r) => subtract(r, grow(c, rule.value)));
      rest = rest.filter((r) => r.x2 > r.x1 && r.y2 > r.y1);
      if (!rest.length) continue;
      const far = bboxOf(rest);
      const corners = [[far.x1, far.y1], [far.x1, far.y2], [far.x2, far.y1], [far.x2, far.y2]];
      let d = Infinity;
      for (const c of tieCuts) {
        if (c.well !== well) continue;
        const reach = Math.max(...corners.map(([x, y]) => Math.max(Math.max(0, c.x1 - x, x - c.x2), Math.max(0, c.y1 - y, y - c.y2))));
        d = Math.min(d, reach);
      }
      const what = tie === "well" ? "P-diffusion" : "N-diffusion";
      const tieName = tie === "well" ? "N-well tap" : "substrate tap";
      push({
        rule: "tap-distance",
        layer: "DIFF",
        bbox: far,
        value: Number.isFinite(d) ? Math.round(d) : 0,
        required: rule.value,
        shapes: [s.id],
        message: Number.isFinite(d)
          ? `${rule.note}: this ${what} reaches ${um(Math.round(d))} from the nearest ${tieName}; the most allowed is ${um(rule.value)}.`
          : `${rule.note}: this ${what} has no ${tieName} ${tie === "well" ? "in its N-well" : "anywhere"}.`,
        fix: `Add a ${tieName} within ${um(rule.value)} of this diffusion (a row of ties along the device, or a guard ring), or split the device into shorter rows with ties between them.`,
      });
    }
  }

  // area of connected same-layer groups
  for (const [layer, min] of Object.entries(rules.minArea) as [LayerName, number][]) {
    const list = byLayer.get(layer) ?? [];
    const ix = idx(layer);
    const uf = new UnionFind();
    const id = new Map<LayoutRect, number>();
    for (const s of list) id.set(s, uf.make());
    for (const a of list) for (const b of ix.query(a)) if (a !== b && touches(a, b)) uf.union(id.get(a)!, id.get(b)!);
    const groups = new Map<number, LayoutRect[]>();
    for (const s of list) pushMap(groups, uf.find(id.get(s)!), s);
    for (const g of groups.values()) {
      if (!g.some(inRegion) || g.some(isPin)) continue;
      const a = unionArea(g);
      if (a >= min) continue;
      push({
        rule: "area",
        layer,
        bbox: bboxOf(g),
        value: a,
        required: min,
        shapes: g.map((s) => s.id),
        message: `${LAYER[layer].label} island has ${(a / 1e6).toFixed(4)} µm² of area; the minimum is ${(min / 1e6).toFixed(4)} µm².`,
        fix: `Enlarge this ${LAYER[layer].label.toLowerCase()} island (or join it to a larger one).`,
      });
    }
  }
  // keep-out of fixed foundry cells: nothing of ours on a layer the cell occupies, except a via
  // landing that stays on one of the cell's pins, and dummy fill: it carries no net, and Fill keeps
  // it clear of the cell's real metal (from the foundry's GDS), which the foundry decks check.
  if (keepouts.length) {
    const pinsByLayer = new Map<LayerName, LayoutRect[]>();
    for (const s of all) if (isPin(s)) pushMap(pinsByLayer, s.layer, s);
    for (const k of keepouts) {
      if (!inRegion(k)) continue;
      const cell = k.id.includes("/") ? k.id.slice(0, k.id.lastIndexOf("/")) : "the foundry cell";
      const owner = (s: LayoutRect) => (s.id.includes("/") ? s.id.slice(0, s.id.lastIndexOf("/")) : "");
      const pins = (pinsByLayer.get(k.layer) ?? []).filter((p) => overlaps(p, k) && owner(p) === owner(k));
      for (const s of idx(k.layer).query(k)) {
        // Another foundry cell's pin is its real metal: it may not sit in this cell's keep-out.
        const foreignPin = isPin(s) && owner(s) !== owner(k);
        if ((isPin(s) && !foreignPin) || s.role === "keepout" || s.role === "fill" || !overlaps(s, k)) continue;
        if (pins.some((p) => s.x1 >= p.x1 && s.x2 <= p.x2 && s.y1 >= p.y1 && s.y2 <= p.y2)) continue;
        // A wire of the pin's own net reaching a pin drawn on the routing metal: what lies inside the keep-out is on the pin.
        const ix = { x1: Math.max(s.x1, k.x1), y1: Math.max(s.y1, k.y1), x2: Math.min(s.x2, k.x2), y2: Math.min(s.y2, k.y2) };
        if (s.net !== undefined && pins.some((p) => p.net === s.net && ix.x1 >= p.x1 && ix.x2 <= p.x2 && ix.y1 >= p.y1 && ix.y2 <= p.y2)) continue;
        push({
          rule: "keepout",
          layer: k.layer,
          bbox: { x1: Math.max(s.x1, k.x1), y1: Math.max(s.y1, k.y1), x2: Math.min(s.x2, k.x2), y2: Math.min(s.y2, k.y2) },
          value: 0,
          required: 0,
          shapes: [s.id, k.id],
          message: `${LAYER[k.layer].label} reaches into the keep-out of foundry cell ${cell}, where it could short to or crowd the foundry's own ${LAYER[k.layer].label.toLowerCase()}.`,
          fix: `Move this ${LAYER[k.layer].label.toLowerCase()} out of the cell's keep-out, cross it on a higher metal, or land it only on one of the cell's pins.`,
        });
      }
    }
  }
  // A pin lies on its own layer's metal: the GDS writes a pin as a pin-purpose box, and a part of
  // it with no drawn shape under it is a pin of nothing (IHP's Pin.a–h). The pins of placed cells
  // too, where they land in this cell; a foundry cell's pins are its own GDS's.
  // A 45° polygon covers what is inside its outline (the checks above see it as inscribed slabs).
  const polygons = flat.shapes.filter((s) => s.points && s.points.length >= 3);
  const inPolygon = (b: Box, layer: LayerName) =>
    polygons.some((q) => q.layer === layer && overlaps(q, b) && [[b.x1, b.y1], [b.x2, b.y1], [b.x1, b.y2], [b.x2, b.y2]].every(([x, y]) => pointInPolygon(x + Math.sign(cx(b) - x), y + Math.sign(cy(b) - y), q.points!)));
  for (const p of placedPins(unflattened)) {
    if (!inRegion(p) || LAYER[p.layer]?.kind === "marker") continue;
    const under = idx(p.layer).query(p).concat(keepouts.filter((k) => k.layer === p.layer && overlaps(k, p)));
    const bare = uncovered(p, under).filter((b) => !inPolygon(b, p.layer));
    if (!bare.length) continue;
    push({
      rule: "pin",
      layer: p.layer,
      bbox: bboxOf(bare),
      value: 0,
      required: 0,
      shapes: [],
      message: `Pin ${p.net} has ${LAYER[p.layer].label.toLowerCase()} pin area with no ${LAYER[p.layer].label.toLowerCase()} under it.`,
      fix: `Shrink pin ${p.net} to the ${LAYER[p.layer].label.toLowerCase()} it marks, or draw the metal under all of it.`,
    });
  }

  // spacing between two layers: field poly to diffusion, a poly contact to diffusion, N-well to diffusion outside it
  const dist = (a: Box, b: Box) => Math.hypot(Math.max(0, Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2)), Math.max(0, Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2)));
  const gapOf = (a: Box, b: Box): Box => ({
    x1: Math.min(a.x2, b.x2, Math.max(a.x1, b.x1)),
    y1: Math.min(a.y2, b.y2, Math.max(a.y1, b.y1)),
    x2: Math.max(a.x1, b.x1, Math.min(a.x2, b.x2)),
    y2: Math.max(a.y1, b.y1, Math.min(a.y2, b.y2)),
  });
  const islandsOf = new Map<LayerName, (s: LayoutRect) => number>();
  const islandOf = (layer: LayerName) => {
    let f = islandsOf.get(layer);
    if (!f) {
      const list = byLayer.get(layer) ?? [];
      const uf = new UnionFind();
      const id = new Map<LayoutRect, number>();
      for (const s of list) id.set(s, uf.make());
      for (const a of list) for (const b of idx(layer).query(a)) if (a !== b && touches(a, b)) uf.union(id.get(a)!, id.get(b)!);
      f = (s: LayoutRect) => uf.find(id.get(s)!);
      islandsOf.set(layer, f);
    }
    return f;
  };
  const real = (s: LayoutRect) => s.role !== "fill" && !isPin(s);
  for (const rule of rules.layerSpacing ?? []) {
    const isle = islandOf(rule.a);
    // the a-islands that touch each b shape belong to it (its own gate, its own well), so they are not "unrelated"
    const touching = new Map<number, Set<LayoutRect>>();
    for (const a of byLayer.get(rule.a) ?? []) {
      for (const b of idx(rule.b).query(a)) {
        if (!overlaps(a, b) && !touches(a, b)) continue;
        const k = isle(a);
        let set = touching.get(k);
        if (!set) touching.set(k, (set = new Set()));
        set.add(b);
      }
    }
    const bOk = (b: LayoutRect) => {
      if (!real(b)) return false;
      if (rule.bOutside && idx(rule.bOutside).query(b).some((o) => contains(o, cx(b), cy(b)))) return false;
      if (rule.bType) {
        const p = pimps.query(b).some((o) => contains(o, cx(b), cy(b)));
        if ((rule.bType === "p") !== p) return false;
      }
      return true;
    };
    // On a metal, "unrelated" means not connected: the metal joined to what the a-island touches
    // (a MIM capacitor's bottom plate and the via pads on it) is its own too.
    const bIsle = LAYER[rule.b].kind === "metal" ? islandOf(rule.b) : undefined;
    const ownIsles = new Map<number, Set<number>>();
    if (bIsle) for (const [k, set] of touching) ownIsles.set(k, new Set([...set].map(bIsle)));
    for (const a of byLayer.get(rule.a) ?? []) {
      if (!inRegion(a) || !real(a)) continue;
      if (rule.aOn && !idx(rule.aOn).query(a).some((o) => overlaps(o, a))) continue;
      const own = touching.get(isle(a));
      const ownB = ownIsles.get(isle(a));
      for (const b of idx(rule.b).query(grow(a, rule.value))) {
        if (overlaps(a, b) || touches(a, b) || own?.has(b) || (bIsle && ownB?.has(bIsle(b))) || !bOk(b)) continue;
        const d = dist(a, b);
        if (d >= rule.value) continue;
        push({
          rule: "layer-spacing",
          layer: rule.a,
          bbox: gapOf(a, b),
          value: Math.round(d),
          required: rule.value,
          shapes: [a.id, b.id],
          message: `${rule.note}: ${LAYER[rule.a].label} is ${um(Math.round(d))} from ${LAYER[rule.b].label.toLowerCase()}; the minimum is ${um(rule.value)}.`,
          fix: `Move the ${LAYER[rule.a].label.toLowerCase()} ${um(Math.ceil(rule.value - d))} further from this ${LAYER[rule.b].label.toLowerCase()}.`,
        });
      }
    }
  }

  // Field poly beside its own transistor's bare diffusion: a source/drain pad flared out next to
  // the gate (the island test above skips diffusion the poly touches). Field poly is the poly off
  // the diffusion, bare diffusion the diffusion off the poly; they must keep the rule's spacing
  // where they face each other (corner to corner is not facing).
  for (const rule of (rules.layerSpacing ?? []).filter((r) => r.a === "POLY" && r.b === "DIFF" && !r.aOn && !r.bOutside && !r.bType)) {
    const seen = new Set<string>();
    for (const a of byLayer.get("POLY") ?? []) {
      if (!inRegion(a) || !real(a)) continue;
      // Diffusion apart from the poly is measured above; here only what it touches or crosses.
      const near = idx("DIFF").query(grow(a, rule.value)).filter((b) => real(b) && (overlaps(a, b) || touches(a, b)));
      if (!near.some((b) => overlaps(a, b))) continue;
      let field: Box[] = [a];
      for (const b of near) if (overlaps(a, b)) field = field.flatMap((f) => subtract(f, b));
      for (const b of near) {
        let bare: Box[] = [b];
        for (const p of idx("POLY").query(b)) if (overlaps(p, b)) bare = bare.flatMap((x) => subtract(x, p));
        for (const f of field) {
          for (const d of bare) {
            const runX = Math.min(f.x2, d.x2) - Math.max(f.x1, d.x1), runY = Math.min(f.y2, d.y2) - Math.max(f.y1, d.y1);
            const gap = runX > 0 ? Math.max(f.y1 - d.y2, d.y1 - f.y2) : runY > 0 ? Math.max(f.x1 - d.x2, d.x1 - f.x2) : -1;
            if (gap < 0 || gap >= rule.value) continue;
            const bbox = gapOf(f, d);
            const key = `${bbox.x1},${bbox.y1},${bbox.x2},${bbox.y2}`;
            if (seen.has(key)) continue;
            seen.add(key);
            push({
              rule: "layer-spacing",
              layer: "POLY",
              bbox,
              value: Math.round(gap),
              required: rule.value,
              shapes: [a.id, b.id],
              message: `${rule.note}: field ${LAYER.POLY.label.toLowerCase()} is ${um(Math.round(gap))} from the ${LAYER.DIFF.label.toLowerCase()} beside its gate; the minimum is ${um(rule.value)}.`,
              fix: `Pull the ${LAYER.DIFF.label.toLowerCase()} ${um(Math.ceil(rule.value - gap))} back from the gate, keeping the channel's width up to it.`,
            });
          }
        }
      }
    }
  }

  // spacing to wide wires
  for (const rule of rules.wideSpacing ?? []) {
    const isle = islandOf(rule.layer);
    for (const a of byLayer.get(rule.layer) ?? []) {
      if (!inRegion(a) || !real(a) || a.x2 - a.x1 <= rule.width || a.y2 - a.y1 <= rule.width) continue;
      for (const b of idx(rule.layer).query(grow(a, rule.value))) {
        if (b === a || !real(b) || overlaps(a, b) || touches(a, b) || isle(a) === isle(b)) continue;
        const d = dist(a, b);
        if (d >= rule.value) continue;
        // The length the two run side by side (none corner to corner), against the rule's run length.
        if (rule.runLength) {
          const runX = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1), runY = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
          if (Math.max(runX, runY) <= rule.runLength) continue;
        }
        push({
          rule: "wide-spacing",
          layer: rule.layer,
          bbox: gapOf(a, b),
          value: Math.round(d),
          required: rule.value,
          shapes: [a.id, b.id],
          message: `${rule.note}: ${LAYER[rule.layer].label} is ${um(Math.round(d))} from a wire wider than ${um(rule.width)}; the minimum there is ${um(rule.value)}.`,
          fix: `Move it ${um(Math.ceil(rule.value - d))} further from the wide wire, or slot the wide wire below ${um(rule.width)}.`,
        });
      }
    }
  }

  // process antenna
  if (!opts.skipAntenna) for (const v of antennaViolations(layout, all, rules, inRegion)) push(v);
  return out;
}

/**
 * The process-antenna part of `runDrc` alone (the same findings, without ids): for the generator,
 * which bridges a gate's long riser up a layer where it finds one, and for the antenna repair.
 */
export function runAntennaCheck(layout: LayoutCell, rules: DrcRules = layout.rules): Omit<DrcViolation, "id">[] {
  layout = rectilinearView(flattenLayout(layout));
  const all = layout.shapes.filter((s) => s.layer !== "BOUNDARY" && s.role !== "keepout");
  return antennaViolations(layout, all, rules, () => true);
}

/** The antenna rules a check uses: the package's, else an area ratio of DEFAULT_ANTENNA_RATIO on every metal. */
export function antennaRules(rules: DrcRules): AntennaRule[] {
  if (rules.antenna?.length) return rules.antenna;
  return METAL_STACK.filter((l) => rules.minWidth[l] !== undefined).map((l) => ({ layer: l, ratio: DEFAULT_ANTENNA_RATIO, mode: "area", note: `${LAYER[l].label} antenna (no limit in the PDK package; ${DEFAULT_ANTENNA_RATIO}× the gate area assumed)` }));
}

/**
 * Process antenna: while the chip is built bottom up, a gate's conductor collects charge until a
 * diffusion joins it. For each layer with a rule, the conductors made so far (poly, contacts, the
 * metals up to that one and the vias between them) are joined; every piece that reaches a gate
 * but no diffusion (and no foundry cell's pin, whose cell may protect it) is measured against the
 * gate area it reaches: the layer's drawn area ("area", poly counted only off the gates), its
 * perimeter times its thickness ("sidewall"), or with `cumulative` the metals up to it summed.
 */
function antennaViolations(layout: LayoutCell, all: LayoutRect[], rules: DrcRules, inRegion: (s: Box) => boolean): Omit<DrcViolation, "id">[] {
  const list = antennaRules(rules);
  if (!list.length) return [];
  const out: Omit<DrcViolation, "id">[] = [];
  const by = new Map<LayerName, LayoutRect[]>();
  for (const s of all) if (s.role !== "fill") pushMap(by, s.layer, s);
  const diffs = by.get("DIFF") ?? [];
  const polys = by.get("POLY") ?? [];
  const diffIx = new SpatialIndex(diffs);
  // gates: poly over diffusion
  const gates: { poly: LayoutRect; box: Box }[] = [];
  for (const p of polys) {
    for (const d of diffIx.query(p)) {
      if (!overlaps(p, d)) continue;
      gates.push({ poly: p, box: { x1: Math.max(p.x1, d.x1), y1: Math.max(p.y1, d.y1), x2: Math.min(p.x2, d.x2), y2: Math.min(p.y2, d.y2) } });
    }
  }
  if (!gates.length) return [];
  const stack: LayerName[] = ["POLY", ...METAL_STACK.filter((l) => by.has(l))];
  const ruleFor = new Map(list.map((r) => [r.layer, r]));
  const top = Math.max(...list.map((r) => stack.indexOf(r.layer)));
  if (top < 0) return [];
  const cutsUpTo = (k: number) => CUT_LINKS.filter(([, ls]) => ls.filter((l) => l !== "DIFF").every((l) => stack.indexOf(l) >= 0 && stack.indexOf(l) <= k));
  const sizeOf = (r: AntennaRule, shapes: LayoutRect[]) => {
    if (r.mode === "sidewall") {
      const t = r.thickness ?? 0;
      return perimeterOf(shapes) * t;
    }
    return unionArea(shapes);
  };
  const last = stack.length - 1;
  const cumulative = list.filter((r) => r.cumulative && stack.includes(r.layer)).sort((x, y) => stack.indexOf(x.layer) - stack.indexOf(y.layer));
  // Built bottom up: each level adds its layer and the cuts that now have both ends, to one
  // union of what is joined so far (a level's islands are the last level's, joined further).
  const uf = new UnionFind();
  const id = new Map<LayoutRect, number>();
  const ix = new Map<LayerName, SpatialIndex<LayoutRect>>();
  const shapes: LayoutRect[] = [];
  const cutDone = new Set<LayerName>();
  const protectedMembers: number[] = [];
  for (let k = 0; k <= last; k++) {
    const layer = stack[k];
    const added = by.get(layer) ?? [];
    for (const s of added) {
      id.set(s, uf.make());
      shapes.push(s);
    }
    const lix = new SpatialIndex(added);
    ix.set(layer, lix);
    for (const s of added) for (const o of lix.query(s)) if (o !== s && touches(o, s)) uf.union(id.get(o)!, id.get(s)!);
    for (const [c, links] of cutsUpTo(k)) {
      if (cutDone.has(c)) continue;
      cutDone.add(c);
      for (const cut of by.get(c) ?? []) {
        let first: number | undefined;
        let onDiff = false;
        for (const l of links) {
          if (l === "DIFF") {
            if (diffIx.query(cut).some((d) => overlaps(d, cut))) onDiff = true;
            continue;
          }
          for (const o of ix.get(l)?.query(cut) ?? []) {
            if (!overlaps(o, cut)) continue;
            if (first === undefined) first = id.get(o)!;
            else uf.union(first, id.get(o)!);
          }
        }
        if (onDiff && first !== undefined) protectedMembers.push(first);
      }
    }
    const rule = ruleFor.get(layer);
    const perLayer = rule && !rule.cumulative && k <= top;
    if (!perLayer && !(k === last && cumulative.length)) continue;
    const isProtected = new Set(protectedMembers.map((r) => uf.find(r)));
    // A foundry cell's pin: its cell (a pad's ESD diodes) may protect the net.
    for (const s of shapes) if (s.role === "pin") isProtected.add(uf.find(id.get(s)!));
    const groups = new Map<number, LayoutRect[]>();
    for (const s of shapes) pushMap(groups, uf.find(id.get(s)!), s);
    const gatesOf = new Map<number, Box[]>();
    for (const g of gates) pushMap(gatesOf, uf.find(id.get(g.poly)!), g.box);
    for (const [root, members] of groups) {
      const g = gatesOf.get(root);
      if (!g || isProtected.has(root)) continue;
      const gateArea = unionArea(g.map((b, i) => ({ ...b, id: `g${i}`, layer: "POLY" as LayerName })));
      if (gateArea <= 0) continue;
      const net = members.find((s) => s.net)?.net;
      const report = (r: AntennaRule, on: LayoutRect[], ratio: number, what: string) =>
        out.push({
          rule: "antenna",
          layer: r.layer,
          bbox: bboxOf(on),
          value: Math.round(ratio),
          required: r.ratio,
          shapes: on.map((s) => s.id),
          message: `${r.note}: ${net ? `net ${net} ` : ""}reaches ${Math.round(ratio)}× its gate area ${what}; the limit is ${r.ratio}×.`,
          fix: `Jump the long run up to a higher metal near the gate, so it is built after a diffusion joins the net, or add an antenna diode on the net next to the gate.`,
        });
      if (perLayer) {
        const on = members.filter((s) => s.layer === layer);
        if (on.length && on.some(inRegion)) {
          const size = layer === "POLY" && rule.mode === "area" ? Math.max(0, unionArea(on) - gateArea) : sizeOf(rule, on);
          if (size / gateArea > rule.ratio) report(rule, on, size / gateArea, `on ${LAYER[layer].label.toLowerCase()} before any diffusion joins it`);
        }
      }
      // Cumulative limits are on the whole net (as the foundry deck measures them), reported once
      // at the lowest metal where the sum first goes over.
      if (k === last && cumulative.length && members.some(inRegion)) {
        let sum = 0;
        let upTo = 0;
        for (const r of cumulative) {
          const at = stack.indexOf(r.layer);
          for (; upTo <= at; upTo++) if (stack[upTo] !== "POLY") sum += sizeOf(r, members.filter((s) => s.layer === stack[upTo]));
          if (sum / gateArea > r.ratio) {
            const on = members.filter((s) => s.layer !== "POLY" && stack.indexOf(s.layer) <= at);
            report(r, on, sum / gateArea, `in metal up to ${LAYER[r.layer].label.toLowerCase()} with no diffusion on the net`);
            break;
          }
        }
      }
    }
  }
  return out;
}

/** Outline length of the union of the shapes (nm). */
function perimeterOf(shapes: Box[]): number {
  if (!shapes.length) return 0;
  const xs = [...new Set(shapes.flatMap((s) => [s.x1, s.x2]))].sort((a, b) => a - b);
  let p = 0;
  // vertical edges: sweep columns, count changes of coverage across each x
  const coverY = (x0: number, x1: number) => {
    const iv = shapes.filter((s) => s.x1 <= x0 && s.x2 >= x1).map((s) => [s.y1, s.y2] as [number, number]).sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const [a, b] of iv) {
      const last = merged[merged.length - 1];
      if (last && a <= last[1]) last[1] = Math.max(last[1], b);
      else merged.push([a, b]);
    }
    return merged;
  };
  const len = (iv: [number, number][]) => iv.reduce((t, [a, b]) => t + b - a, 0);
  const symDiff = (a: [number, number][], b: [number, number][]) => {
    // length covered by exactly one of the two interval lists
    const pts = [...new Set([...a, ...b].flat())].sort((x, y) => x - y);
    let t = 0;
    const inside = (iv: [number, number][], y: number) => iv.some(([p, q]) => p <= y && y < q);
    for (let i = 0; i + 1 < pts.length; i++) {
      const m = (pts[i] + pts[i + 1]) / 2;
      if (inside(a, m) !== inside(b, m)) t += pts[i + 1] - pts[i];
    }
    return t;
  };
  let prev: [number, number][] = [];
  for (let i = 0; i + 1 < xs.length; i++) {
    const cur = coverY(xs[i], xs[i + 1]);
    p += symDiff(prev, cur); // vertical edges at xs[i]
    // horizontal edges across this column: two per covered interval
    p += 2 * cur.length * (xs[i + 1] - xs[i]);
    prev = cur;
  }
  p += len(prev); // the last column's right edges
  return p;
}


/** The pins of a layout and of every cell it places (not foundry cells), where they land in it. */
function placedPins(layout: LayoutCell, trail: string[] = []): LayoutPin[] {
  const out: LayoutPin[] = [...layout.pins];
  for (const ref of layout.refs ?? []) {
    const def = layout.library?.[ref.cell];
    if (!def || def.foundry || trail.includes(def.name) || trail.length > 32) continue;
    for (const p of placedPins(def, [...trail, layout.name])) out.push({ ...p, net: `${ref.id}/${p.net}`, ...refBoxOf(ref, p) });
  }
  return out;
}

/** The parts of `box` that no rectangle of `cover` covers. */
function uncovered(box: Box, cover: Box[]): Box[] {
  let rest: Box[] = [{ x1: box.x1, y1: box.y1, x2: box.x2, y2: box.y2 }];
  for (const c of cover) {
    rest = rest.flatMap((r) => subtract(r, c));
    if (!rest.length) break;
  }
  return rest.filter((r) => r.x2 > r.x1 && r.y2 > r.y1);
}

/**
 * Whether the metal around `s` (it and the same-layer shapes `near`) holds, across each side of
 * `s` narrower than `min`, a box `min` long spanning `s`: the merged polygon is at least `min` wide
 * there, so `s` is a piece of a wider shape rather than a narrow one.
 */
function wideThrough(s: Box, min: number, near: Box[]): boolean {
  const cover = [s, ...near];
  const axis = (lo: number, hi: number, edges: number[], box: (a: number) => Box) => {
    if (hi - lo >= min) return true;
    const from = hi - min, to = lo;
    const starts = [...new Set([from, to, ...edges.flatMap((e) => [e, e - min])])].filter((a) => a >= from && a <= to);
    return starts.some((a) => covered(box(a), cover));
  };
  return (
    axis(s.y1, s.y2, near.flatMap((o) => [o.y1, o.y2]), (a) => ({ x1: s.x1, x2: s.x2, y1: a, y2: a + min })) &&
    axis(s.x1, s.x2, near.flatMap((o) => [o.x1, o.x2]), (a) => ({ y1: s.y1, y2: s.y2, x1: a, x2: a + min }))
  );
}

// Built-in DRC engine: width, spacing, same-net notch, cut-size, off-grid, enclosure, tap distance, device well spacing, and area.
// Pure: PDK-agnostic.

import {
  LAYER,
  LAYERS,
  tapDistanceFor,
  type Box,
  type DrcRules,
  type LayerName,
  type LayoutCell,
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
  grow,
  overlaps,
  subtract,
  touches,
  unionArea,
} from "./layout-spatial.ts";

export interface DrcViolation {
  id: string;
  rule: "width" | "spacing" | "notch" | "enclosure" | "area" | "tap-distance" | "off-grid" | "cut-size" | "keepout";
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
export function runDrc(layout: LayoutCell, rules: DrcRules = layout.rules, opts: { region?: Box; limit?: number } = {}): DrcViolation[] {
  // 45° polygons are checked as the rectangles inscribed in them.
  layout = rectilinearView(flattenLayout(layout));
  const out: DrcViolation[] = [];
  const limit = opts.limit ?? 5000;
  const region = opts.region;
  const inRegion = (s: Box) => !region || overlaps(grow(region, rules.lambda * 10), s) || touches(region, s);
  // A fixed foundry cell is checked by its keep-out only: the shapes inside it are the
  // foundry's, and its pins (pieces of its metal) only cover the vias that land on them.
  // An RF keep-out on a marker layer (an inductor's fill exclusion) only blocks dummy fill.
  const keepouts = layout.shapes.filter((s) => s.role === "keepout" && LAYER[s.layer].kind !== "marker");
  const all = layout.shapes.filter((s) => s.layer !== "BOUNDARY" && s.role !== "keepout");
  const isPin = (s: LayoutRect) => s.role === "pin";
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
      if (!inRegion(s) || isPin(s)) continue;
      const w = Math.min(s.x2 - s.x1, s.y2 - s.y1);
      if (w >= min) continue;
      // a narrow sliver fully inside wider same-layer shapes is not a violation
      const others = idx(layer).query(s).filter((o) => o !== s && Math.min(o.x2 - o.x1, o.y2 - o.y1) >= min);
      if (covered(s, others)) continue;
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
      }
    }
    const queryDist = layer === "NWELL" ? Math.max(min, extraWellReach) : min;
    for (const a of list) {
      if (!inRegion(a) || isPin(a)) continue;
      const islA = !cutLayers.has(layer) ? (layer === "NWELL" ? wuf.find(isl.get(a)!) : island.find(isl.get(a)!)) : -1;
      for (const b of ix.query(grow(a, queryDist))) {
        if (a === b || isPin(b)) continue;
        const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (touches(a, b) || overlaps(a, b)) continue;
        const islB = !cutLayers.has(layer) ? (layer === "NWELL" ? wuf.find(isl.get(b)!) : island.find(isl.get(b)!)) : -2;
        if (!cutLayers.has(layer) && islA === islB) continue;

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
        const sameNet = !cutLayers.has(layer) && a.net !== undefined && a.net === b.net && !isWellDeviceSpacing;
        if (sameNet) {
          // Only report a notch when the parallel facing gap (or narrow slit) is not bridged by same-layer geometry.
          if (gapBox.x2 > gapBox.x1 && gapBox.y2 > gapBox.y1 && covered(gapBox, ix.query(gapBox))) continue;
          // Ignore non-orthogonal corner proximity between separate rectangles of the same net unless orthogonal gap exists.
          if (dx > 0 && dy > 0) continue;
          push({
            rule: "notch",
            layer,
            bbox: gapBox,
            value: Math.round(d),
            required: req,
            shapes: [a.id, b.id],
            message: `${LAYER[layer].label} shapes on net ${a.net} have a ${um(Math.round(d))} notch/gap; the minimum is ${um(req)}.`,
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
      if (rule.where && !idx(rule.where).query(s).some((o) => overlaps(o, s))) continue;
      const ends = rule.ends ?? rule.value;
      const reach = Math.max(rule.value, ends);
      const cover = rule.outer.flatMap((l) => idx(l).query(grow(s, reach)));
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

  // latch-up: every transistor diffusion within reach of a tie of its own well (or of the substrate)
  if (rules.tapDistance?.length) {
    const diffs = byLayer.get("DIFF") ?? [];
    const cuts = idx("CONT");
    const tieCuts: (Box & { well: number })[] = [];
    for (const d of diffs) if (isTie(d)) for (const c of cuts.query(d)) if (overlaps(c, d)) tieCuts.push({ x1: c.x1, y1: c.y1, x2: c.x2, y2: c.y2, well: wellOf(d) });
    const tix = new SpatialIndex(tieCuts);
    const deviceOf = new Map(layout.devices.map((d) => [d.id, d]));
    for (const s of diffs) {
      // Dummy fill crossed by poly fill is not a transistor.
      if (!inRegion(s) || isTie(s) || s.role === "fill") continue;
      const owner = s.device ? deviceOf.get(s.device) : undefined;
      if (owner ? owner.kind !== "nmos" && owner.kind !== "pmos" : s.role !== "channel" && s.role !== "sd" && !polys.query(s).some((p) => overlaps(p, s))) continue;
      const well = wellOf(s);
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
  // landing that stays on one of the cell's pins.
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
        if ((isPin(s) && !foreignPin) || s.role === "keepout" || !overlaps(s, k)) continue;
        if (pins.some((p) => s.x1 >= p.x1 && s.x2 <= p.x2 && s.y1 >= p.y1 && s.y2 <= p.y2)) continue;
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
  return out;
}

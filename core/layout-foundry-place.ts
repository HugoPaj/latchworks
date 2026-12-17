// A fixed foundry cell (`layout.devices.<id>.cell`, e.g. a bipolar) placed as one device: the
// cell as a placement of the foundry's structure, and around it the vias up past the metals it
// keeps clear, the risers above its keep-out and the substrate tie it may lack.
// Pure; nothing here names a specific PDK.

import type { Pdk, PdkDevice } from "./pdk.ts";
import { foundryCellLayout } from "./foundry-cells.ts";
import { CUT_LINKS, METAL_STACK, type Box, type DrcRules, type LayerName, type LayoutCell, type RefRotation } from "./layout-types.ts";
import { bboxOf, refBoxOf, snap, snapGrid } from "./layout-spatial.ts";
import { Builder, substrateTap, type Unit } from "./layout-pcell.ts";

const cutBetween = (lo: LayerName, hi: LayerName) => CUT_LINKS.find(([, ls]) => ls.length === 2 && ls[0] === lo && ls[1] === hi)?.[0];

/**
 * The narrowest square pad (and wire) on a metal that holds the cuts above and below it with
 * their larger ("end") enclosure, at the layer's least width and area: so the risers of a
 * small foundry cell's pins fit side by side.
 */
function padSide(rules: DrcRules, layer: LayerName): number {
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  let need = Math.max(rules.minWidth[layer] ?? 3 * rules.lambda, Math.sqrt(rules.minArea[layer] ?? 0));
  for (const r of rules.minEnclosure) {
    if (!r.outer.includes(layer) || r.only || (r.where && r.where !== layer) || !CUT_LINKS.some(([c, ls]) => c === r.inner && ls.includes(layer))) continue;
    need = Math.max(need, (rules.cutSize?.[r.inner] ?? 2 * rules.lambda) + 2 * Math.max(r.value, r.ends ?? 0));
  }
  return Math.ceil(need / (2 * g)) * 2 * g;
}

/**
 * The pad on `layer` right above a foundry cell's pin, stretched along the pin when the pin is
 * narrower than the square pad and the cell keeps that layer clear nearby (IHP's `npn13G2`: its
 * base and collector pins are 0.24 µm strips 0.24 µm from the emitter's metal 2). The short side
 * holds the cuts with their larger enclosure, the long side gives the area rule. Null: square.
 */
function stripPad(rules: DrcRules, layer: LayerName, pin: Box): { w: number; h: number } | null {
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const side = padSide(rules, layer);
  const narrow = Math.min(pin.x2 - pin.x1, pin.y2 - pin.y1);
  if (narrow >= side) return null;
  let short = rules.minWidth[layer] ?? 3 * rules.lambda;
  for (const r of rules.minEnclosure) {
    if (!r.outer.includes(layer) || r.only || (r.where && r.where !== layer) || !CUT_LINKS.some(([c, ls]) => c === r.inner && ls.includes(layer))) continue;
    short = Math.max(short, (rules.cutSize?.[r.inner] ?? 2 * rules.lambda) + 2 * Math.max(r.value, r.ends ?? 0));
  }
  short = Math.ceil(short / (2 * g)) * 2 * g;
  const long = Math.max(short, Math.ceil((rules.minArea[layer] ?? 0) / short / (2 * g)) * 2 * g);
  return pin.x2 - pin.x1 >= pin.y2 - pin.y1 ? { w: long, h: short } : { w: short, h: long };
}

/**
 * Cuts (and pads on every layer but the first, unless `padFirst`) from metal `from` up to metal
 * `to` at (x, y). `strip` shapes the pad right above the first layer (see `stripPad`).
 */
function climb(g: Builder, from: LayerName, to: LayerName, x: number, y: number, net: string, padFirst: boolean, strip?: { w: number; h: number } | null) {
  const lam = g.lam;
  const a = METAL_STACK.indexOf(from), b = METAL_STACK.indexOf(to);
  const pad = (l: LayerName, s?: { w: number; h: number } | null) => {
    const hw = s ? s.w / 2 : padSide(g.rules, l) / 2, hh = s ? s.h / 2 : hw;
    g.r(l, x - hw, y - hh, x + hw, y + hh, net, "via");
  };
  for (let i = a; i < b; i++) {
    const lo = METAL_STACK[i], hi = METAL_STACK[i + 1];
    const cut = cutBetween(lo, hi);
    if (!cut) throw new Error(`The PDK has no cut between ${lo} and ${hi}, so a foundry cell's pin cannot be reached. Put the cell's pins on another layer in its pdk.json.`);
    if (i > a || padFirst) pad(lo, i === a + 1 ? strip : null);
    g.r(cut, x - lam, y - lam, x + lam, y + lam, net, "via");
    pad(hi, i === a ? strip : null);
  }
}

/**
 * A fixed foundry cell (`layout.devices.<id>.cell`) placed for one copy of a device: the cell
 * itself is a placement of the foundry's structure; around it the unit draws, from each pin,
 * a via up past every metal the cell uses, a riser above the cell's keep-out and a column to
 * the access edge, and a substrate tie beside the keep-out for a substrate pin the cell lacks.
 */
export function foundryUnit(pdk: Pdk, rules: DrcRules, refId: string, instId: string, dev: PdkDevice, nets: Record<string, string>, cell: string | LayoutCell, m: number): Unit {
  // A key of the package's `layout.cells`, or a cell made at run time (a foundry PCell's, core/pcell.ts).
  const child = typeof cell === "string" ? foundryCellLayout(pdk, cell) : cell;
  const cellId = typeof cell === "string" ? cell : child.name;
  // A PCell's cell whose pins stand one above another (a resistor drawn along y) is turned a
  // quarter, so each pin's riser climbs clear of the others; never one the package keeps upright.
  const stacked = !!child.foundry?.pcell && !child.foundry.upright && child.pins.some((a, i) => child.pins.some((b, j) => j > i && a.name !== b.name && a.x1 < b.x2 && b.x1 < a.x2));
  const place = { x: 0, y: 0, rot: (stacked ? 90 : 0) as RefRotation };
  const seen = stacked
    ? { ...child, shapes: child.shapes.map((s) => ({ ...s, ...refBoxOf(place, s) })), pins: child.pins.map((p) => ({ ...p, ...refBoxOf(place, p) })), bbox: refBoxOf(place, child.bbox) }
    : child;
  const g = new Builder(rules, instId);
  const lam = rules.lambda;
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const keep = seen.shapes.filter((s) => s.role === "keepout");
  const used = METAL_STACK.filter((l) => keep.some((k) => k.layer === l) || seen.pins.some((p) => p.layer === l));
  const riser = METAL_STACK[Math.max(1, used.length ? METAL_STACK.indexOf(used[used.length - 1]) + 1 : 1)];
  if (!riser) throw new Error(`Foundry cell ${cellId} keeps every metal clear, so nothing can reach its pins. Leave a metal out of its keep-out in pdk.json.`);
  // Where the risers come back down to metal 2: above the keep-out of every metal in between.
  const between = METAL_STACK.slice(1, METAL_STACK.indexOf(riser));
  const kTop = Math.max(seen.bbox.y2, ...keep.filter((k) => between.includes(k.layer)).map((k) => k.y2));
  const yUp = snapGrid(kTop + 2 * lam + Math.max(rules.minSpacing.MET2 ?? 0, 2 * lam), grid);
  const kb = bboxOf(keep.length ? keep : [seen.bbox]);
  // Columns as narrow as metal 2 allows (a channel via still fits), so neighbouring pins' risers fit.
  const col = Math.max(padSide(rules, "MET2"), (rules.cutSize?.VIA2 ?? 2 * lam) + 2 * Math.max(0, ...rules.minEnclosure.filter((r) => r.inner === "VIA2" && r.outer.includes("MET2")).map((r) => Math.max(r.value, r.ends ?? 0))));
  for (const pin of dev.pins) {
    const net = nets[pin.name] ?? "";
    const p = seen.pins.find((q) => q.name === pin.name);
    if (!p) {
      if (pin.role !== "substrate" && pin.role !== "bulk") throw new Error(`Foundry cell ${cellId} has no pin ${pin.name} for ${dev.label}. Declare it under layout.cells.${cellId}.pins in the package's pdk.json.`);
      substrateTap(g, snap(kb.x2 + 8 * lam), snap(seen.bbox.y1), net, instId, pin.name);
      continue;
    }
    if (!METAL_STACK.includes(p.layer)) throw new Error(`Foundry cell ${cellId} has its pin ${pin.name} on ${p.layer}, not on a metal, so nothing can reach it. Draw this device with Latchworks' own generator instead.`);
    const x = snapGrid((p.x1 + p.x2) / 2, grid), y = snapGrid((p.y1 + p.y2) / 2, grid);
    const above = METAL_STACK[METAL_STACK.indexOf(p.layer) + 1];
    climb(g, p.layer, riser, x, y, net, false, above && keep.some((k) => k.layer === above) ? stripPad(rules, above, p) : null);
    if (riser === "MET2") g.column(net, x - col / 2, y - col / 2, [{ device: instId, pin: pin.name }], col);
    else {
      const rw = padSide(rules, riser) / 2;
      g.r(riser, x - rw, y - rw, x + rw, yUp + rw, net, "riser");
      climb(g, "MET2", riser, x, yUp, net, true);
      g.column(net, x - col / 2, yUp - col / 2, [{ device: instId, pin: pin.name }], col);
    }
  }
  // The keep-out takes part in spacing and in where the access edge is; it is drawn by the placement.
  for (const k of keep) g.shapes.push({ ...k });
  const u = g.finish([]);
  // A PCell's cell is drawn at the device's own w and l (a fixed cell has one size, not compared).
  const at = child.foundry?.pcell ? child.foundry.params : undefined;
  u.devices = [{ id: instId, kind: dev.kind, device: dev.id, w: at?.w ?? 0, l: at?.l ?? 0, fingers: 1, m, nets, bbox: bboxOf(u.shapes) }];
  u.ref = { id: refId, cell: child.name, x: 0, y: 0, rot: place.rot, nets: Object.fromEntries(child.pins.map((p) => [p.name, nets[p.name] ?? ""])), device: instId };
  u.library = child;
  return u;
}

// Vertical overlap capacitance between conductors on different layers of the routing stack
// (poly and every metal), for the post-layout netlist (core/pex.ts). Where a wire crosses or
// runs over a wire of another net on a nearby layer, the area they share couples the two
// nets, and that area of the upper wire no longer sees the substrate (it is shielded), so its
// area capacitance to ground is taken off there to avoid counting it twice.
//
// Density: the package's `layout.parasitics.overlapCap["UPPER/LOWER"]` (aF/µm²) when it
// declares one; else derived from the two layers' area capacitance to substrate, which a
// parallel-plate picture gives as ε/h: the plate between the layers is ε/(h_upper − h_lower),
// that is 1 / (1/areaCap_upper − 1/areaCap_lower). Gate poly over diffusion is left to the
// MOS models (diffusion is not part of the stack here). Pure: runs in the UI and in Node.

import { LAYER, ROUTING, type Box, type LayerName } from "./layout-types.ts";
import type { ParasiticTech } from "./pex.ts";

export interface OverlapPiece {
  id: string;
  layer: LayerName;
  box: Box;
  net: string;
}

export interface OverlapResult {
  /** Coupling between nets (aF), keyed by the two net names sorted and joined with NUL. */
  pairs: Map<string, number>;
  /** Per upper piece id: the area (µm²) shielded from the substrate by conductors below it. */
  shielded: Map<string, number>;
  /** Every overlap found between different nets, for reports and tests. */
  overlaps: { upper: string; lower: string; upperNet: string; lowerNet: string; areaUm2: number; aF: number }[];
}

const areaCapOf = (tech: ParasiticTech | undefined, l: LayerName) => tech?.layers?.[l]?.areaCap ?? LAYER[l].areaCap ?? 0;

/** Overlap capacitance density between two layers (aF/µm²), `upper` above `lower`. */
export function overlapDensity(tech: ParasiticTech | undefined, upper: LayerName, lower: LayerName): number {
  const declared = tech?.overlapCap?.[`${upper}/${lower}`];
  if (declared !== undefined) return declared;
  const au = areaCapOf(tech, upper), al = areaCapOf(tech, lower);
  if (au <= 0) return 0;
  // Plates at heights ε/au and ε/al above the substrate.
  if (al > au) return 1 / (1 / au - 1 / al);
  return au;
}

/**
 * Overlap capacitance among the pieces of the routing stack. `levels` is how many layers apart
 * two layers may be and still couple (1: neighbours only, the default).
 */
export function overlapCapacitance(pieces: OverlapPiece[], tech: ParasiticTech | undefined, opts: { levels?: number } = {}): OverlapResult {
  const levels = Math.max(1, Math.floor(opts.levels ?? 1));
  const byLayer = new Map<LayerName, OverlapPiece[]>();
  for (const p of pieces) if (ROUTING.includes(p.layer)) byLayer.set(p.layer, [...(byLayer.get(p.layer) ?? []), p]);
  const pairs = new Map<string, number>();
  const shielded = new Map<string, number>();
  const overlaps: OverlapResult["overlaps"] = [];
  for (let i = 0; i < ROUTING.length; i++) {
    const lower = byLayer.get(ROUTING[i]);
    if (!lower?.length) continue;
    // A coarse grid over the lower layer, so each upper piece looks only near itself.
    const bin = 5000;
    const grid = new Map<string, OverlapPiece[]>();
    for (const p of lower)
      for (let gx = Math.floor(p.box.x1 / bin); gx <= Math.floor(p.box.x2 / bin); gx++)
        for (let gy = Math.floor(p.box.y1 / bin); gy <= Math.floor(p.box.y2 / bin); gy++) {
          const k = `${gx},${gy}`;
          const l = grid.get(k);
          if (l) l.push(p);
          else grid.set(k, [p]);
        }
    for (let j = i + 1; j <= Math.min(ROUTING.length - 1, i + levels); j++) {
      const upperLayer = ROUTING[j];
      const upper = byLayer.get(upperLayer);
      if (!upper?.length) continue;
      const density = overlapDensity(tech, upperLayer, ROUTING[i]);
      for (const u of upper) {
        const seen = new Set<OverlapPiece>();
        for (let gx = Math.floor(u.box.x1 / bin); gx <= Math.floor(u.box.x2 / bin); gx++)
          for (let gy = Math.floor(u.box.y1 / bin); gy <= Math.floor(u.box.y2 / bin); gy++)
            for (const l of grid.get(`${gx},${gy}`) ?? []) {
              if (seen.has(l)) continue;
              seen.add(l);
              const w = Math.min(u.box.x2, l.box.x2) - Math.max(u.box.x1, l.box.x1);
              const h = Math.min(u.box.y2, l.box.y2) - Math.max(u.box.y1, l.box.y1);
              if (w <= 0 || h <= 0) continue;
              const area = (w * h) / 1e6;
              // Only the nearest layer below shields the upper wire from the substrate.
              if (j === i + 1) shielded.set(u.id, (shielded.get(u.id) ?? 0) + area);
              if (u.net === l.net) continue;
              const aF = area * density;
              if (aF <= 0) continue;
              const k = [u.net, l.net].sort().join("\u0000");
              pairs.set(k, (pairs.get(k) ?? 0) + aF);
              overlaps.push({ upper: u.id, lower: l.id, upperNet: u.net, lowerNet: l.net, areaUm2: area, aF });
            }
      }
    }
  }
  // A piece cannot be shielded over more than its own area (overlapping pieces below it).
  for (const p of pieces) {
    const s = shielded.get(p.id);
    if (s !== undefined) shielded.set(p.id, Math.min(s, ((p.box.x2 - p.box.x1) * (p.box.y2 - p.box.y1)) / 1e6));
  }
  return { pairs, shielded, overlaps };
}

// The cells chip finishing draws itself rather than placing from the foundry's GDS: the
// package's bond pad and the seal ring at the die edge (as the foundry's generator draws it),
// each a drawn foundry cell with keep-outs. Pure and PDK-agnostic.

import type { GdsBox, GdsCell } from "./gds.ts";
import type { Pdk, PdkSealRing } from "./pdk.ts";
import { deriveRules, isLayer, newShapeId, type Box, type LayerName, type LayoutCell, type LayoutFoundry, type LayoutPin, type LayoutRect } from "./layout-types.ts";
import { chipFinishing, padRingOf } from "./pad-ring-package.ts";

/** The bond pad of the package as a drawn cell (its lower-left corner at 0, 0). */
export function bondpadCell(pdk: Pdk): LayoutCell {
  const pr = padRingOf(pdk);
  const bp = pr.bondpad;
  if (!bp) throw new Error(`The ${pdk.manifest.name} pad library declares no bond pad. Add layout.padRing.bondpad to the package (docs/pdk-package-format.md).`);
  if (!isLayer(bp.conductor)) throw new Error(`The bond pad's conductor "${bp.conductor}" is not a layout layer. Fix layout.padRing.bondpad in the package.`);
  const name = `${pr.library}_bondpad_${Math.round(bp.width / 1000)}x${Math.round(bp.height / 1000)}`;
  const boxes: GdsBox[] = bp.layers.map((l) => {
    const [x1, y1, x2, y2] = l.box ?? [0, 0, bp.width, bp.height];
    const g = l.grow ?? 0;
    return { layer: l.gds[0], datatype: l.gds[1], x1: x1 - g, y1: y1 - g, x2: x2 + g, y2: y2 + g };
  });
  const box: Box = { x1: 0, y1: 0, x2: bp.width, y2: bp.height };
  const layer = bp.conductor as LayerName;
  const drawn: GdsCell = { name, boxes };
  return drawnCell(pdk, name, "bondpad", drawn, box, [{ id: newShapeId("k"), layer, ...box, role: "keepout" }], [{ name: "pad", net: "pad", layer, ...box }]);
}

function drawnCell(pdk: Pdk, name: string, id: string, drawn: GdsCell, bbox: Box, keepouts: LayoutRect[], pins: LayoutPin[]): LayoutCell {
  const rules = deriveRules(pdk);
  const foundry: LayoutFoundry = { cell: id, file: "", structure: name, drawn };
  return {
    name,
    pdk: pdk.id,
    lambda: rules.lambda,
    shapes: [...keepouts, ...pins.map((p) => ({ id: newShapeId("p"), layer: p.layer, x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2, net: p.net, role: "pin" as const })), { id: newShapeId("b"), layer: "BOUNDARY", ...bbox, role: "cell" }],
    labels: [],
    pins,
    devices: [],
    terminals: [],
    ports: pins.map((p) => p.name),
    bbox,
    rules,
    notes: [],
    foundry,
  };
}

/**
 * The seal ring for a die `width` × `height` nm (lower-left at 0, 0), drawn as the foundry's
 * generator draws it: bands along the edges, staircase corners, a line of cuts in the metal
 * band, and the die marked as sealed.
 */
export function sealRingGds(sr: PdkSealRing, width: number, height: number, name: string): GdsCell {
  const boxes: GdsBox[] = [];
  const g = (gds: [number, number], x1: number, y1: number, x2: number, y2: number) => boxes.push({ layer: gds[0], datatype: gds[1], x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2) });
  const { edge: eb, width: cw, steps } = sr;
  const cornerLength = cw * 2;
  const cornerEnd = sr.cornerLength + eb;
  const metalOffset = sr.metalGap + cw + eb;
  const jog = sr.cutJog;
  const viaOffset = metalOffset + sr.cutInset + jog;
  const cornerStartX = cw * (steps + 1);
  // One corner (lower left) as boxes per layer; turned into the other three corners below.
  const corner: { gds: [number, number]; b: Box }[] = [];
  const cb = (gds: [number, number], x1: number, y1: number, x2: number, y2: number) => corner.push({ gds, b: { x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2) } });
  const stair = (gds: [number, number], startX: number, startY: number, offset: number) => {
    for (let k = 0; k < steps; k++) cb(gds, startX - cw * (k + 1), startY + offset + (cornerLength - cw) * k, startX - cw * k, startY + cornerLength + offset + (cornerLength - cw) * k);
    cb(gds, startX - cw * (steps + 1), startY + offset + (cornerLength - cw) * steps, startX - cw * steps, cornerEnd);
  };
  // Passivation.
  cb(sr.passivation, cornerStartX + eb, eb, cornerEnd + eb, cw + eb);
  stair(sr.passivation, cornerStartX + eb, eb, 0);
  // Metal band on every layer.
  const metalStart = cw * (steps + 1) + metalOffset;
  for (const l of sr.metals) stair(l, metalStart, 0, metalOffset);
  // Cut lines.
  for (const c of sr.cuts) {
    const vw = c.width, vl = cw;
    const sx = cw * (steps + 1) + metalOffset - cw / 2 - jog;
    const base: Box = { x1: sx, y1: viaOffset, x2: sx + vw, y2: viaOffset + vl };
    cb(c.gds, base.x1, base.y1, base.x2, base.y2);
    for (let k = 1; k <= steps; k++) {
      // Turned a quarter (x, y) -> (-y, x), then moved.
      const dx = 2 * viaOffset + vl * k + vw - jog, dy = -vl * (k - 1);
      cb(c.gds, -base.y2 + dx, base.x1 + dy, -base.y1 + dx, base.x2 + dy);
      cb(c.gds, base.x1 - cw * (k - 1), base.y1 + cw * (k - 1) - jog, base.x2 - cw * (k - 1), base.y2 + cw * (k - 1) - jog);
    }
    cb(c.gds, sx, viaOffset - jog, cornerEnd, viaOffset - jog + vw);
    cb(c.gds, viaOffset - jog, cornerEnd - cw / 2 - jog, viaOffset - jog + vw, cornerEnd);
  }
  const l = width, w = height;
  for (const { gds, b } of corner) {
    g(gds, b.x1, b.y1, b.x2, b.y2);
    g(gds, l - b.x1, w - b.y1, l - b.x2, w - b.y2); // turned half
    g(gds, l - b.y1, b.x1, l - b.y2, b.x2); // turned a quarter: (x, y) -> (l - y, x)
    g(gds, b.y1, w - b.x1, b.y2, w - b.x2); // three quarters: (x, y) -> (y, w - x)
  }
  // Straight runs.
  g(sr.passivation, eb, cornerEnd, cw + eb, w - cornerEnd);
  g(sr.passivation, cornerEnd, eb, l - cornerEnd, cw + eb);
  g(sr.passivation, l - eb, cornerEnd, l - cw - eb, w - cornerEnd);
  g(sr.passivation, cornerEnd, w - eb, l - cornerEnd, w - cw - eb);
  for (const m of sr.metals) {
    g(m, metalOffset, cornerEnd, metalOffset + cw, w - cornerEnd);
    g(m, cornerEnd, metalOffset, l - cornerEnd, metalOffset + cw);
    g(m, l - metalOffset, cornerEnd, l - cw - metalOffset, w - cornerEnd);
    g(m, cornerEnd, w - metalOffset, l - cornerEnd, w - cw - metalOffset);
  }
  for (const c of sr.cuts) {
    const vw = c.width;
    g(c.gds, viaOffset - jog, cornerEnd, viaOffset + vw - jog, w - cornerEnd);
    g(c.gds, cornerEnd, viaOffset - jog, l - cornerEnd, viaOffset + vw - jog);
    g(c.gds, l - viaOffset + jog, cornerEnd, l - vw - viaOffset + jog, w - cornerEnd);
    g(c.gds, cornerEnd, w - viaOffset + jog, l - cornerEnd, w - vw - viaOffset + jog);
  }
  g(sr.boundary, 0, 0, l, w);
  return { name, boxes };
}

/** How deep the seal ring reaches in from the die edge along a side, and at the corners. */
export function sealRingDepth(sr: PdkSealRing): { side: number; corner: number } {
  return { side: sr.edge + sr.width + sr.metalGap + sr.width, corner: sr.cornerLength + sr.edge };
}

/** The seal ring as a drawn cell over a die `width` × `height` nm, kept clear on every layout layer in its band. */
export function sealRingCell(pdk: Pdk, width: number, height: number): LayoutCell {
  const sr = pdk.layout?.sealRing;
  if (!sr) throw new Error(chipFinishing(pdk).sealRingNote!);
  const name = `sealring_${Math.round(width / 1000)}x${Math.round(height / 1000)}`;
  const drawn = sealRingGds(sr, width, height, name);
  const { side, corner } = sealRingDepth(sr);
  const frame: Box[] = [
    { x1: 0, y1: 0, x2: width, y2: side },
    { x1: 0, y1: height - side, x2: width, y2: height },
    { x1: 0, y1: side, x2: side, y2: height - side },
    { x1: width - side, y1: side, x2: width, y2: height - side },
    { x1: 0, y1: 0, x2: corner, y2: corner },
    { x1: width - corner, y1: 0, x2: width, y2: corner },
    { x1: 0, y1: height - corner, x2: corner, y2: height },
    { x1: width - corner, y1: height - corner, x2: width, y2: height },
  ];
  // Every layout layer the package maps to a mask layer the ring draws on.
  const drawnLayers = new Set([...sr.metals, ...sr.cuts.map((c) => c.gds)].map((g) => g.join("/")));
  const layers = Object.entries(pdk.layout?.layers ?? {}).filter(([l, m]) => isLayer(l) && drawnLayers.has(m.gds.join("/"))).map(([l]) => l as LayerName);
  const keepouts = layers.flatMap((layer) => frame.map((b) => ({ id: newShapeId("k"), layer, ...b, role: "keepout" as const })));
  return drawnCell(pdk, name, "sealring", drawn, { x1: 0, y1: 0, x2: width, y2: height }, keepouts, []);
}

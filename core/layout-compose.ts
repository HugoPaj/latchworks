// Composing a cell of blocks: placed sub-cells in rows that wrap at a width (or rows given by
// instance name), every connection between them routed with the assisted router, and each port
// brought out to a pin on the cell's north or south edge. The generator uses it for a cell made
// only of blocks when it is given `maxWidth` or `blockRows` (one channel row would run as wide as
// all the blocks side by side); `routeOpenNets` is also the `route_open` op of MCP `patch_layout`
// and the CLI's `route`. Pure; nothing here names a PDK.

import { newShapeId, type LayerName, type LayoutCell, type LayoutRef } from "./layout-types.ts";
import { refBoxOf, snapGrid } from "./layout-spatial.ts";
import { computeRatsnest, type RatsnestLine } from "./layout-extract.ts";
import { applyRouteSegments, assistRoute, routingStack } from "./layout-router.ts";
import { placeSubcell } from "./layout-hierarchy.ts";
import { addPin } from "./layout-edit.ts";
import { withUpdatedBounds } from "./layout-instance.ts";

export interface RouteOpenOptions {
  /** Only these nets (every open net when left out). */
  nets?: string[];
  /** Metal layers the router may use (default: the second, third and fourth metal of the stack). */
  layers?: LayerName[];
  /** At most this many connections (default 500). */
  limit?: number;
}

export interface RouteOpenResult {
  layout: LayoutCell;
  routed: { net: string; lengthNm: number; vias: number }[];
  /** Connections left open, each with why and what to do. */
  failed: { net: string; from: { x: number; y: number }; to: { x: number; y: number }; why: string }[];
}

/** The default layers for routing between blocks: metal 2 to metal 4 (metal 1 is the cells' own). */
export function blockRoutingLayers(layout: Pick<LayoutCell, "rules">): LayerName[] {
  const stack = routingStack(layout);
  return stack.slice(1, 4).length ? stack.slice(1, 4) : stack;
}

const lengthOf = (r: RatsnestLine) => Math.abs(r.to.x - r.from.x) + Math.abs(r.to.y - r.from.y);

/**
 * Routes the layout's open connections (its ratsnest), shortest first, each with the assisted
 * router (`assistRoute`, checked with the built-in DRC), until none is left or none of those left
 * can be routed. A connection the router cannot make stays open and is listed with why.
 */
export function routeOpenNets(layout: LayoutCell, opts: RouteOpenOptions = {}): RouteOpenResult {
  const layers = opts.layers?.length ? opts.layers : blockRoutingLayers(layout);
  const start = layers[0];
  const want = opts.nets?.length ? new Set(opts.nets.map((n) => n.toLowerCase())) : null;
  const routed: RouteOpenResult["routed"] = [];
  const failed: RouteOpenResult["failed"] = [];
  const tried = new Set<string>();
  const key = (r: RatsnestLine) => `${r.net}|${r.from.x},${r.from.y}|${r.to.x},${r.to.y}`;
  for (let k = 0; k < (opts.limit ?? 500); k++) {
    const open = computeRatsnest(layout)
      .filter((r) => (!want || want.has(r.net.toLowerCase())) && !tried.has(key(r)))
      .sort((a, b) => lengthOf(a) - lengthOf(b));
    if (!open.length) break;
    const r = open[0];
    tried.add(key(r));
    const res = assistRoute(layout, { net: r.net, from: r.from, to: r.to, startLayer: start, endLayer: start, allowedLayers: layers });
    if (!res.ok) {
      failed.push({ net: r.net, from: r.from, to: r.to, why: `${res.message} Move the blocks apart or route ${r.net} by hand, then run the router again.` });
      continue;
    }
    layout = applyRouteSegments(layout, res.segments);
    routed.push({ net: r.net, lengthNm: res.lengthNm, vias: res.vias });
  }
  // Connections that a later route made unnecessary are not failures.
  const still = new Set(computeRatsnest(layout).map((r) => r.net));
  return { layout, routed, failed: failed.filter((f) => still.has(f.net)) };
}

export interface BlockPlacement {
  id: string;
  child: LayoutCell;
  /** Child net → this cell's net. */
  nets: Record<string, string>;
  /** The schematic cell the child is the layout of (`LayoutRef.source`). */
  source?: string;
}

export interface ComposeOptions {
  /** Wrap to a new row before a block would pass this width (nm). */
  maxWidth?: number;
  /** The rows by instance name, top row first; blocks not named go in a last row. */
  rows?: string[][];
  /** Space between blocks and between rows (nm; default 6 µm). */
  gap?: number;
  /** Ports, each brought out to a pin on an edge. */
  ports?: string[];
  /** The edge each port goes to: N or S (N when left out). */
  pinEdges?: Record<string, "N" | "S" | "E" | "W">;
  layers?: LayerName[];
}

/**
 * A cell of placed blocks in rows (top row first, left to right, `gap` apart), every connection
 * between them routed, and each port on a pin at the north or south edge. `template` gives the
 * cell its rules and name. The notes say what could not be done.
 */
export function composeBlockRows(template: LayoutCell, blocks: BlockPlacement[], opts: ComposeOptions = {}): { layout: LayoutCell; notes: string[] } {
  const notes: string[] = [];
  const gap = opts.gap ?? 6000;
  const g = template.rules.grid && template.rules.grid > 0 ? template.rules.grid : 5;
  const rows: BlockPlacement[][] = [];
  if (opts.rows?.length) {
    const byId = new Map(blocks.map((b) => [b.id.toLowerCase(), b]));
    const used = new Set<string>();
    for (const r of opts.rows) {
      const row = r.map((id) => byId.get(id.toLowerCase())).filter((b): b is BlockPlacement => !!b && !used.has(b.id));
      for (const id of r) if (!byId.has(id.toLowerCase())) notes.push(`Rows: ${id} is not a block of this cell; it is left out of the rows.`);
      for (const b of row) used.add(b.id);
      if (row.length) rows.push(row);
    }
    const rest = blocks.filter((b) => !used.has(b.id));
    if (rest.length) rows.push(rest);
  } else {
    let row: BlockPlacement[] = [], x = 0;
    for (const b of blocks) {
      const w = b.child.bbox.x2 - b.child.bbox.x1;
      if (row.length && opts.maxWidth !== undefined && x + w > opts.maxWidth) {
        rows.push(row);
        row = [];
        x = 0;
      }
      row.push(b);
      x += w + gap;
    }
    if (row.length) rows.push(row);
  }
  let L: LayoutCell = { ...template, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], refs: [], library: {}, notes: [], markers: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 } };
  delete L.layoutConstraints;
  let y = 0;
  for (const row of rows) {
    const h = Math.max(...row.map((b) => b.child.bbox.y2 - b.child.bbox.y1));
    let x = 0;
    for (const b of row) {
      L = placeSubcell(L, b.child, { x: snapGrid(x, g), y: snapGrid(y - h, g) }, { id: b.id, nets: b.nets, ...(b.source ? { source: b.source } : {}) }).layout;
      x += b.child.bbox.x2 - b.child.bbox.x1 + gap;
    }
    y -= h + gap;
  }
  const widest = Math.max(...rows.map((r) => r.reduce((a, b) => a + b.child.bbox.x2 - b.child.bbox.x1, 0) + gap * (r.length - 1)));
  if (opts.maxWidth !== undefined && widest > opts.maxWidth) notes.push(`Rows: a block is wider than ${opts.maxWidth / 1000} µm on its own, so a row runs to ${widest / 1000} µm.`);
  const layers = opts.layers?.length ? opts.layers : blockRoutingLayers(L);
  const r = routeOpenNets(L, { layers });
  L = r.layout;
  for (const f of r.failed) notes.push(`Routing ${f.net}: ${f.why}`);

  // Ports: from a block's pin straight out to the edge, a pin there.
  const box = L.bbox;
  for (const net of opts.ports ?? []) {
    const ref = (L.refs ?? []).find((q) => Object.values(q.nets ?? {}).includes(net));
    if (!ref) {
      notes.push(`Port ${net}: no block brings it out, so it has no pin. Connect it to a block's pin in the schematic.`);
      continue;
    }
    let edge = opts.pinEdges?.[net] ?? "N";
    if (edge === "E" || edge === "W") {
      notes.push(`Port ${net}: a cell of blocks brings its pins out on the north or south edge; ${net} goes north.`);
      edge = "N";
    }
    const childNet = Object.entries(ref.nets!).find(([, n]) => n === net)![0];
    const cp = L.library![ref.cell].pins.find((q) => q.net === childNet);
    if (!cp) continue;
    const b = refBoxOf(ref as LayoutRef, cp);
    const x0 = snapGrid((b.x1 + b.x2) / 2, g * 2);
    const edgeY = edge === "N" ? box.y2 + 2000 : box.y1 - 2000;
    // Straight out first; when another port's wire is in the way, the pin moves along the edge.
    let x = x0;
    let res = assistRoute(L, { net, from: { x: x0, y: (b.y1 + b.y2) / 2 }, to: { x: x0, y: edgeY }, startLayer: cp.layer, endLayer: layers[0], allowedLayers: layers });
    for (const dx of [-2000, 2000, -4000, 4000, -8000, 8000]) {
      if (res.ok) break;
      const r2 = assistRoute(L, { net, from: { x: x0, y: (b.y1 + b.y2) / 2 }, to: { x: x0 + dx, y: edgeY }, startLayer: cp.layer, endLayer: layers[0], allowedLayers: layers });
      if (r2.ok) {
        res = r2;
        x = x0 + dx;
      }
    }
    if (!res.ok) {
      notes.push(`Port ${net}: ${res.message} Its pin stays on the block.`);
      continue;
    }
    const before = new Set(L.shapes.map((s) => s.id));
    L = applyRouteSegments(L, res.segments);
    const w = Math.max(L.rules.minWidth[layers[0]] ?? 4 * L.lambda, 4 * L.lambda);
    const half = snapGrid(w / 2, g);
    const pin = { x1: x - half, x2: x + half, y1: edge === "N" ? edgeY - 2 * half : edgeY, y2: edge === "N" ? edgeY : edgeY + 2 * half };
    // The pin stays on the wire that reaches the edge: a pin wider than its metal is a pin shape
    // with no metal under it, which the foundry decks flag (IHP's Pin.f) and the GDS keeps apart.
    const wire = L.shapes.find((s) => !before.has(s.id) && s.layer === layers[0] && s.x1 <= x && s.x2 >= x && s.y1 <= edgeY && s.y2 >= edgeY);
    if (wire) {
      pin.x1 = Math.max(pin.x1, wire.x1);
      pin.x2 = Math.min(pin.x2, wire.x2);
      pin.y1 = Math.max(pin.y1, wire.y1);
      pin.y2 = Math.min(pin.y2, wire.y2);
    }
    L = addPin(L, { name: net, net, layer: layers[0], ...pin });
  }
  const bounded = withUpdatedBounds(L, L.shapes);
  return { layout: { ...bounded, shapes: [...bounded.shapes.filter((s) => s.layer !== "BOUNDARY"), { id: newShapeId(), layer: "BOUNDARY", ...bounded.bbox, role: "cell" }] }, notes };
}

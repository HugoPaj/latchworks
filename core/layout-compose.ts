// Composing a cell of blocks: placed sub-cells in rows that wrap at a width (or rows given by
// instance name), every connection between them routed with the assisted router, and each port
// brought out to a pin on the cell's north or south edge. The generator uses it for a cell made
// only of blocks when it is given `maxWidth` or `blockRows` (one channel row would run as wide as
// all the blocks side by side); `routeOpenNets` is also the `route_open` op of MCP `patch_layout`
// and the CLI's `route`. Rows made from `maxWidth` that leave a net open, or route one round a block,
// are tried in another order.
// Pure; nothing here names a PDK.

import { newShapeId, type LayerName, type LayoutCell, type LayoutRef } from "./layout-types.ts";
import { refBoxOf, snapGrid } from "./layout-spatial.ts";
import { computeRatsnest, type RatsnestLine } from "./layout-extract.ts";
import { applyRouteSegments, assistRoute, routingStack, type RouteTaper } from "./layout-router.ts";
import { placeSubcell } from "./layout-hierarchy.ts";
import { addPin } from "./layout-edit.ts";
import { withUpdatedBounds } from "./layout-instance.ts";
import { netWidthRules } from "./layout-constraints.ts";
import { hookUpMacros } from "./layout-macro.ts";

export interface RouteOpenOptions {
  /** Only these nets (every open net when left out). */
  nets?: string[];
  /** Metal layers the router may use (default: the second, third and fourth metal of the stack). */
  layers?: LayerName[];
  /** At most this many connections (default 500). */
  limit?: number;
  /**
   * Wire width per net (nm): routed at that width, tapering to the routing width where it leaves
   * a narrower terminal. Default: the layout's net rules (`minWidthNm` of its constraints).
   */
  widths?: Record<string, number>;
  /**
   * How much longer than the distance between its ends a connection may be when it has to go
   * round a block (nm; `AssistRouteOptions.maxDetour`, which gives the default). 0: never.
   */
  maxDetour?: number;
}

export interface RouteOpenResult {
  layout: LayoutCell;
  /** Each connection routed; `detourNm` when it goes round a block (how much longer than the distance between its ends). */
  routed: { net: string; lengthNm: number; vias: number; widthNm?: number; tapers?: RouteTaper[]; detourNm?: number }[];
  /** Connections left open, each with why and what to do. */
  failed: { net: string; from: { x: number; y: number }; to: { x: number; y: number }; why: string }[];
  /** What to know about the routes taken: each net that goes round a block, by how much, and what to do. */
  notes: string[];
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
 *
 * The first pass keeps each route to the window around its ends. The connections it left open
 * get one more pass once the others are in (what blocked one may have moved; skipped when nothing
 * routed, since nothing moved), still direct, then a last pass in which a route may go round a block
 * (`maxDetour`): so every direct route is drawn before any detour takes its room, and each detour
 * is said in `notes`.
 */
export function routeOpenNets(layout: LayoutCell, opts: RouteOpenOptions = {}): RouteOpenResult {
  const layers = opts.layers?.length ? opts.layers : blockRoutingLayers(layout);
  const start = layers[0];
  const stack = routingStack(layout);
  const want = opts.nets?.length ? new Set(opts.nets.map((n) => n.toLowerCase())) : null;
  const routed: RouteOpenResult["routed"] = [];
  const failed: RouteOpenResult["failed"] = [];
  const tried = new Set<string>();
  const key = (r: RatsnestLine) => `${r.net}|${r.from.x},${r.from.y}|${r.to.x},${r.to.y}`;
  const widths = new Map(Object.entries(opts.widths ?? Object.fromEntries(netWidthRules(layout.layoutConstraints, layout.rules))));
  // Pass 0: direct. Pass 1: what failed, direct again once others are in (what blocked it may have
  // moved; only when something was routed since). Pass 2: what is still open, now allowed to go round a block.
  const detours = opts.maxDetour !== 0;
  let pass = 0, routedBefore = 0;
  // Each connection's last failure: in the pass that goes round, one that failed for a reason a
  // detour does not change (the DRC refused its route, an end is closed in) is not tried again, and
  // one that found no path near its ends skips that window (`goRound`).
  const lastFail = new Map<string, { onlyRound: boolean; failure: RouteOpenResult["failed"][number] }>();
  for (let k = 0; k < (opts.limit ?? 500); k++) {
    let open = computeRatsnest(layout)
      .filter((r) => (!want || want.has(r.net.toLowerCase())) && !tried.has(key(r)))
      .sort((a, b) => lengthOf(a) - lengthOf(b));
    while (!open.length && failed.length && pass < 2) {
      const next = pass === 0 && routed.length > routedBefore ? 1 : detours ? 2 : 3;
      if (next > 2) break;
      pass = next;
      routedBefore = routed.length;
      tried.clear();
      failed.length = 0;
      open = computeRatsnest(layout)
        .filter((r) => !want || want.has(r.net.toLowerCase()))
        .sort((a, b) => lengthOf(a) - lengthOf(b));
    }
    if (!open.length) break;
    const r = open[0];
    tried.add(key(r));
    const width = widths.get(r.net);
    // An end on a metal below the routing layers (a block's metal-1 rail or pin) is reached with a via stack down to it.
    const below = (l?: LayerName) => (l && stack.indexOf(l) >= 0 && stack.indexOf(l) < stack.indexOf(start) ? l : start);
    const maxDetour = pass === 2 ? opts.maxDetour : 0;
    const prev = pass === 2 ? lastFail.get(key(r)) : undefined;
    if (prev && !prev.onlyRound) {
      failed.push(prev.failure);
      continue;
    }
    const res = assistRoute(layout, { net: r.net, from: r.from, to: r.to, startLayer: below(r.fromLayer), endLayer: below(r.toLayer), allowedLayers: layers, ...(width ? { width, taper: true } : {}), ...(maxDetour !== undefined ? { maxDetour } : {}), ...(prev ? { goRound: true } : {}) });
    if (!res.ok) {
      const failure = { net: r.net, from: r.from, to: r.to, why: /by hand|run (the router|it) again/.test(res.message) ? res.message : `${res.message} Move the blocks apart or route ${r.net} by hand, then run the router again.` };
      failed.push(failure);
      lastFail.set(key(r), { onlyRound: !!res.onlyRound, failure });
      continue;
    }
    layout = applyRouteSegments(layout, res.segments);
    routed.push({ net: r.net, lengthNm: res.lengthNm, vias: res.vias, ...(width ? { widthNm: width } : {}), ...(res.tapers?.length ? { tapers: res.tapers } : {}), ...(res.detourNm !== undefined ? { detourNm: res.detourNm } : {}) });
  }
  // Connections that a later route made unnecessary are not failures; one still open that no
  // route failed on (a wire that did not join the two parts) is one.
  const open = computeRatsnest(layout).filter((r) => !want || want.has(r.net.toLowerCase()));
  const still = new Set(open.map((r) => r.net));
  const out = failed.filter((f) => still.has(f.net));
  for (const r of open)
    if (!out.some((f) => f.net === r.net)) out.push({ net: r.net, from: r.from, to: r.to, why: `The router's wire did not join ${r.net}'s two parts. Route ${r.net} by hand, then run the router again.` });
  const um = (nm: number) => `${+(nm / 1000).toFixed(2)} µm`;
  const notes = routed
    .filter((x) => x.detourNm !== undefined)
    .map((x) => `Routing ${x.net}: it goes round a block, ${um(x.detourNm!)} longer than the distance between its ends (${um(x.lengthNm)} in all). Place its ends so they face each other to shorten it.`);
  return { layout, routed, failed: out, notes };
}

/**
 * Turns each placed macro left for right where more of its edge pins face away from the blocks
 * they connect to than toward them (a macro's pins are on its west and east edges, and the routes
 * to the blocks beside it are then short), keeping its place.
 */
export function faceMacros(layout: LayoutCell): LayoutCell {
  const refs = layout.refs ?? [];
  const placed = new Map(refs.map((r) => [r.id, refBoxOf(r, layout.library?.[r.cell]?.bbox ?? { x1: 0, y1: 0, x2: 0, y2: 0 })]));
  const next = refs.map((ref) => {
    const child = layout.library?.[ref.cell];
    if (!child?.foundry?.macro || ref.rot !== 0 || ref.mirror) return ref;
    const me = placed.get(ref.id)!;
    const mid = (me.x1 + me.x2) / 2;
    let pull = 0;
    for (const p of child.pins) {
      const side = p.x1 <= child.bbox.x1 ? -1 : p.x2 >= child.bbox.x2 ? 1 : 0;
      const net = ref.nets?.[p.net];
      if (!side || net === undefined) continue;
      for (const o of refs) {
        if (o.id === ref.id || !Object.values(o.nets ?? {}).includes(net)) continue;
        const b = placed.get(o.id)!;
        const d = (b.x1 + b.x2) / 2 - mid;
        if (d) pull += side * Math.sign(d);
      }
    }
    // Left for right in place: x → (x1 + x2) − x of the outline, y unchanged.
    return pull < 0 ? { ...ref, rot: 180 as const, mirror: true, x: ref.x + child.bbox.x1 + child.bbox.x2 } : ref;
  });
  return next.some((r, i) => r !== refs[i]) ? { ...layout, refs: next } : layout;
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

interface PlacedRows {
  rows: BlockPlacement[][];
  layout: LayoutCell;
  notes: string[];
  failed: RouteOpenResult["failed"];
  /** Nets with a connection that goes round a block. */
  detoured: string[];
  /** The routed wiring's total length (nm). */
  length: number;
}

/** The blocks placed in `rows` (top row first, `gap` apart), macros turned and hooked up, every connection routed. */
function placeAndRoute(template: LayoutCell, rows: BlockPlacement[][], gap: number, g: number, given: LayerName[] | null): PlacedRows {
  let L: LayoutCell = { ...template, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], refs: [], library: {}, notes: [], markers: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 } };
  delete L.layoutConstraints;
  let y = 0;
  // Each row centred on the widest: a symmetric block alone in its row then stands with its axis
  // over the middle of the row it drives (a comparator over its latch and output buffers), so its
  // mirrored pins' wires come out alike, and a narrow row's connections reach either way.
  const widthOf = (row: BlockPlacement[]) => row.reduce((a, b) => a + b.child.bbox.x2 - b.child.bbox.x1, 0) + gap * (row.length - 1);
  const widest = Math.max(...rows.map(widthOf));
  for (const row of rows) {
    const h = Math.max(...row.map((b) => b.child.bbox.y2 - b.child.bbox.y1));
    let x = (widest - widthOf(row)) / 2;
    for (const b of row) {
      L = placeSubcell(L, b.child, { x: snapGrid(x, g), y: snapGrid(y - h, g) }, { id: b.id, nets: b.nets, ...(b.source ? { source: b.source } : {}) }).layout;
      x += b.child.bbox.x2 - b.child.bbox.x1 + gap;
    }
    y -= h + gap;
  }
  L = faceMacros(L);
  const layers = given ?? blockRoutingLayers(L);
  // A hardened macro is reached from outside its keep-out: a stub or strap from each pin to a terminal on the routing metal.
  const hook = hookUpMacros(L, { layer: layers[0] });
  const r = routeOpenNets(hook.layout, { layers });
  const detoured = [...new Set(r.routed.filter((x) => x.detourNm !== undefined).map((x) => x.net))];
  return { rows, layout: r.layout, notes: [...hook.notes, ...r.notes], failed: r.failed, detoured, length: r.routed.reduce((a, x) => a + x.lengthNm, 0) };
}

/** Orders of `n` rows to try, the given order first: every permutation up to four rows, else the given and the reversed. */
function rowOrders(n: number): number[][] {
  const id = [...Array(n).keys()];
  if (n > 4) return [id, [...id].reverse()];
  const out: number[][] = [];
  const perm = (rest: number[], done: number[]) => {
    if (!rest.length) out.push(done);
    rest.forEach((i, k) => perm([...rest.slice(0, k), ...rest.slice(k + 1)], [...done, i]));
  };
  perm(id, []);
  return out;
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
  const widest = Math.max(...rows.map((r) => r.reduce((a, b) => a + b.child.bbox.x2 - b.child.bbox.x1, 0) + gap * (r.length - 1)));
  if (opts.maxWidth !== undefined && widest > opts.maxWidth) notes.push(`Rows: a block is wider than ${opts.maxWidth / 1000} µm on its own, so a row runs to ${widest / 1000} µm.`);
  const given = opts.layers?.length ? opts.layers : null;
  let best = placeAndRoute(template, rows, gap, g, given);
  // Rows the composer chose itself (not given) that leave connections open, or route one round a
  // block: the other orders of the rows (top to bottom) are tried, and the one with the fewest open
  // nets, then the fewest detours, then the shortest wiring, is kept, with a note.
  const unsettled = (x: PlacedRows) => x.failed.length > 0 || x.detoured.length > 0;
  if (!opts.rows?.length && unsettled(best) && rows.length > 1) {
    const first = best;
    const openNets = (x: PlacedRows) => new Set(x.failed.map((f) => f.net)).size;
    const better = (b: PlacedRows, a: PlacedRows) => (openNets(b) - openNets(a) || b.failed.length - a.failed.length || b.detoured.length - a.detoured.length || b.length - a.length) < 0;
    for (const order of rowOrders(rows.length).slice(1)) {
      const t = placeAndRoute(template, order.map((i) => rows[i]), gap, g, given);
      if (better(t, best)) best = t;
      if (!unsettled(best)) break;
    }
    if (best !== first) {
      const names = (rs: BlockPlacement[][]) => rs.map((r) => r.map((b) => b.id).join(", ")).join(" / ");
      const why = first.failed.length ? `left ${[...new Set(first.failed.map((f) => f.net))].join(", ")} open` : `took ${first.detoured.join(", ")} the long way round a block`;
      notes.push(`Rows: in the order ${names(rows)} the router ${why}, so the rows are ${names(best.rows)} (top first). Give blockRows to choose the order yourself.`);
    }
  }
  let L = best.layout;
  notes.push(...best.notes);
  for (const f of best.failed) notes.push(`Routing ${f.net}: ${f.why}`);
  const layers = given ?? blockRoutingLayers(L);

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
    // The child's net under any of its names in the map (a layout read from a GDS keeps its
    // labels' case: VDD for the schematic's vdd).
    const childNets = new Set(Object.entries(ref.nets!).filter(([, n]) => n === net).map(([c]) => c));
    const found = L.library![ref.cell].pins.find((q) => childNets.has(q.net));
    if (!found) {
      notes.push(`Port ${net}: block ${ref.id} has no pin on it, so it has no pin. Add a pin on ${net} to ${ref.cell}'s layout and generate again.`);
      continue;
    }
    // A macro's pin is reached at its access point, outside the macro's keep-out.
    const t = L.terminals.find((q) => q.device === ref.id && q.pin === found.name);
    const cp = t ? { ...found, layer: t.layer, x1: t.x, x2: t.x, y1: t.y, y2: t.y } : found;
    const b = t ? { x1: t.x, x2: t.x, y1: t.y, y2: t.y } : refBoxOf(ref as LayoutRef, cp);
    const x0 = snapGrid((b.x1 + b.x2) / 2, g * 2);
    // Straight out first; when another port's wire is in the way, the pin moves along the edge,
    // and then to the other edge (a macro's many outputs crowd one side).
    const tryEdge = (e: "N" | "S") => {
      const ey = e === "N" ? box.y2 + 2000 : box.y1 - 2000;
      // A pin that cannot go straight out moves along the edge rather than round a block.
      const route = (dx: number) => assistRoute(L, { net, from: { x: x0, y: (b.y1 + b.y2) / 2 }, to: { x: x0 + dx, y: ey }, startLayer: cp.layer, endLayer: layers[0], allowedLayers: layers, maxDetour: 0 });
      const straight = route(0);
      if (straight.ok) return { res: straight, x: x0, edgeY: ey, edge: e };
      for (const dx of [-2000, 2000, -4000, 4000, -8000, 8000, -12000, 12000, -16000, 16000]) {
        const r2 = route(dx);
        if (r2.ok) return { res: r2, x: x0 + dx, edgeY: ey, edge: e };
      }
      return { res: straight, x: x0, edgeY: ey, edge: e };
    };
    let tried = tryEdge(edge);
    if (!tried.res.ok) {
      const other = tryEdge(edge === "N" ? "S" : "N");
      if (other.res.ok) {
        notes.push(`Port ${net}: no way out to the ${edge === "N" ? "north" : "south"} edge, so its pin is on the ${other.edge === "N" ? "north" : "south"} edge.`);
        tried = other;
      }
    }
    const { res, x, edgeY } = tried;
    edge = tried.edge;
    if (!res.ok) {
      // A macro is opaque (its own pins are not the cell's): the pin goes on its access point, on the
      // hookup's metal outside the keep-out, so a parent can still reach the port there.
      const metal = t && L.shapes.find((s) => s.layer === t.layer && s.net === net && s.x1 <= t.x && s.x2 >= t.x && s.y1 <= t.y && s.y2 >= t.y);
      if (t && metal) {
        const half = snapGrid(Math.max(L.rules.minWidth[t.layer] ?? 4 * L.lambda, 4 * L.lambda) / 2, g);
        L = addPin(L, { name: net, net, layer: t.layer, x1: Math.max(metal.x1, t.x - half), x2: Math.min(metal.x2, t.x + half), y1: Math.max(metal.y1, t.y - half), y2: Math.min(metal.y2, t.y + half) });
        notes.push(`Port ${net}: ${res.message} Its pin is at the macro's access point inside the cell, at (${(t.x / 1000).toFixed(2)}, ${(t.y / 1000).toFixed(2)}) µm.`);
      } else if (!t && L.library![ref.cell].foundry === undefined) {
        // A block of ours: the pin goes on the block's own pin, on its metal inside the cell, so the
        // port still has a pin a parent can reach (a wire to it from above, or a move of the block).
        L = addPin(L, { name: net, net, layer: found.layer, ...refBoxOf(ref as LayoutRef, found) });
        notes.push(`Port ${net}: ${res.message} Its pin is on block ${ref.id}'s own pin inside the cell; give it room (a wider maxWidth or another blockRows order) to bring it to the edge.`);
      } else notes.push(`Port ${net}: ${res.message} It has no pin, so LVS reports it. Give it room (a wider maxWidth or another blockRows order) and generate again.`);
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

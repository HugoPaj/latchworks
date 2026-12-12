// Layout hierarchy editing: placing a cell's layout inside another as a sub-cell, moving,
// rotating, mirroring and removing placements, and refreshing a placed cell after it was
// edited. Placements are `LayoutRef`s; the placed layouts live in the parent's `library`.
// DRC, LVS, extraction and parasitic extraction see through them (`flattenLayout` in
// layout.ts), and GDS export writes one structure per cell with references.
//
// Pure: every function takes a LayoutCell and returns a new one (or throws an Error whose
// message says what to do), so the app's undo history, the CLI, the MCP server and the tests
// share them.

import { flattenLayout, layoutLibrary, refBounds, refBoxOf, withMappedPoints, withUpdatedBounds, type Box, type LayoutCell, type LayoutRect, type LayoutRef, type RefRotation } from "./layout.ts";
import { refuseQuarterTurn } from "./layout-instance.ts";
import { hasHookups, hookUpMacro, macroBlockNets, rawSubcktPorts, rehookPlacement, type MacroHookup } from "./layout-macro.ts";
import type { Circuit } from "./netlist.ts";
import { clearanceOf } from "./layout-types.ts";

const gridOf = (layout: LayoutCell) => (layout.rules.grid && layout.rules.grid > 0 ? layout.rules.grid : 5);
const snapTo = (v: number, g: number) => Math.round(v / g) * g || 0;

/** A placement name the layout does not use yet: I1, I2, … (or from `base`). */
export function freeRefId(layout: LayoutCell, base = "I"): string {
  const taken = new Set([...(layout.refs ?? []).map((r) => r.id.toLowerCase()), ...layout.devices.map((d) => d.id.toLowerCase())]);
  for (let i = 1; ; i++) if (!taken.has(`${base}${i}`.toLowerCase())) return `${base}${i}`;
}

function withRefs(layout: LayoutCell, refs: LayoutRef[], library: Record<string, LayoutCell> | undefined = layout.library): LayoutCell {
  // Keep only the library cells something still places.
  const used = new Set(refs.map((r) => r.cell));
  const lib = Object.fromEntries(Object.entries(library ?? {}).filter(([k]) => used.has(k)));
  const { refs: _r, library: _l, ...rest } = layout;
  const base: LayoutCell = refs.length ? { ...rest, refs, library: lib } : rest;
  return withUpdatedBounds(base, base.shapes);
}

function findRef(layout: LayoutCell, id: string): LayoutRef {
  const r = layout.refs?.find((x) => x.id === id);
  if (!r) throw new Error(`${layout.name} has no placed cell called ${id}. Select a placed cell (click its outline) and try again.`);
  return r;
}

export interface PlaceOptions {
  /** Instance name; the next free I1, I2, … when left out. */
  id?: string;
  /** The parent's nets for the cell's nets; its ports keep their own names when left out. */
  nets?: Record<string, string>;
  rot?: RefRotation;
  mirror?: boolean;
  /** The app's id of the project cell the layout belongs to. */
  source?: string;
}

/**
 * Places `child` (a whole layout cell) with its lower-left corner at `at`, on the grid. The
 * child's ports are connected by name unless `nets` says otherwise: draw wires to them, or
 * name the parent's nets the same, and LVS checks the connection.
 */
export function placeSubcell(layout: LayoutCell, child: LayoutCell, at: { x: number; y: number }, opts: PlaceOptions = {}): { layout: LayoutCell; id: string } {
  if (child.pdk !== layout.pdk) throw new Error(`${child.name} is drawn for ${child.pdk}, and this layout for ${layout.pdk}. Generate ${child.name}'s layout for ${layout.pdk} first (migrate the cell), then place it.`);
  if (child.name === layout.name || layoutLibrary(child).some((c) => c.name === layout.name)) throw new Error(`${child.name} contains ${layout.name}, so placing it here would put ${layout.name} inside itself. Place a different cell.`);
  const known = layout.library?.[child.name];
  if (known && known !== child && JSON.stringify(known) !== JSON.stringify(child) && (layout.refs ?? []).some((r) => r.cell === child.name))
    throw new Error(`This layout already places a different version of ${child.name}. Update the placed copies first (Layout, Update placed cells), then place it again.`);
  const id = (opts.id ?? freeRefId(layout)).trim();
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(id)) throw new Error(`"${id}" cannot name a placed cell: start with a letter and use letters, digits and _.`);
  if ((layout.refs ?? []).some((r) => r.id.toLowerCase() === id.toLowerCase()) || layout.devices.some((d) => d.id.toLowerCase() === id.toLowerCase())) throw new Error(`${layout.name} already has an instance called ${id}. Choose another name.`);
  const g = gridOf(layout);
  const rot = opts.rot ?? 0, mirror = !!opts.mirror;
  // Put the transformed cell's lower-left corner at the point.
  const placed = refBoxOf({ x: 0, y: 0, rot, mirror }, child.bbox);
  const ref: LayoutRef = {
    id,
    cell: child.name,
    x: snapTo(at.x - placed.x1, g),
    y: snapTo(at.y - placed.y1, g),
    rot,
    ...(mirror ? { mirror } : {}),
    nets: opts.nets ?? Object.fromEntries(child.ports.map((p) => [p, p])),
    ...(opts.source ? { source: opts.source } : {}),
  };
  return { layout: withRefs(layout, [...(layout.refs ?? []), ref], { ...(layout.library ?? {}), [child.name]: child }), id };
}

/** Moves a placement by (dx, dy) nm on the grid. */
export function moveRef(layout: LayoutCell, id: string, dx: number, dy: number): LayoutCell {
  const g = gridOf(layout);
  const sdx = snapTo(dx, g), sdy = snapTo(dy, g);
  findRef(layout, id);
  if (!sdx && !sdy) return layout;
  return rehookPlacement(layout, withRefs(layout, layout.refs!.map((r) => (r.id === id ? { ...r, x: r.x + sdx, y: r.y + sdy } : r))), id);
}

// A placement's transform as a matrix [a b; c d] (mirror first, then rotation) and back.
type M = [number, number, number, number];
const matOf = (r: Pick<LayoutRef, "rot" | "mirror">): M => {
  const c = Math.round(Math.cos((r.rot * Math.PI) / 180)), s = Math.round(Math.sin((r.rot * Math.PI) / 180));
  const my = r.mirror ? -1 : 1;
  return [c, -s * my, s, c * my];
};
const mul = (p: M, q: M): M => [p[0] * q[0] + p[1] * q[2], p[0] * q[1] + p[1] * q[3], p[2] * q[0] + p[3] * q[2], p[2] * q[1] + p[3] * q[3]];
function fromMat(m: M): { rot: RefRotation; mirror: boolean } {
  const mirror = m[0] * m[3] - m[1] * m[2] < 0;
  // R = A · Mirror⁻¹ (the mirror is its own inverse): its first column is (cos, sin).
  const r = mirror ? mul(m, [1, 0, 0, -1]) : m;
  const rot = ((Math.round((Math.atan2(r[2], r[0]) * 180) / Math.PI) % 360) + 360) % 360;
  return { rot: rot as RefRotation, mirror };
}

/** Applies a linear map `t` about the centre of the placement's box, keeping it on the grid. */
function transformAboutCentre(layout: LayoutCell, id: string, t: M): LayoutCell {
  const r = findRef(layout, id);
  const box = refBounds(layout, r);
  if (!box) throw new Error(`${id} places ${r.cell}, which is not in the layout's library. Delete ${id} and place the cell again.`);
  const g = gridOf(layout);
  // The centre on the grid, the same before and after (half the size rounded down from the
  // lower-left corner), so turns and flips undo exactly whatever the cell's size.
  const half = (v: number) => Math.floor(v / 2 / g) * g;
  const cx = box.x1 + half(box.x2 - box.x1), cy = box.y1 + half(box.y2 - box.y1);
  const { rot, mirror } = fromMat(mul(t, matOf(r)));
  if ((rot === 90 || rot === 270) && rot !== r.rot) refuseQuarterTurn(layout, [r]);
  // New origin: the old one carried around the centre, then moved so the centre stays put.
  const ox = r.x - cx, oy = r.y - cy;
  const next: LayoutRef = { ...r, x: snapTo(t[0] * ox + t[1] * oy + cx, g), y: snapTo(t[2] * ox + t[3] * oy + cy, g), rot };
  if (mirror) next.mirror = true;
  else delete next.mirror;
  const nb = refBounds(layout, next)!;
  next.x += cx - half(nb.x2 - nb.x1) - nb.x1;
  next.y += cy - half(nb.y2 - nb.y1) - nb.y1;
  return rehookPlacement(layout, withRefs(layout, layout.refs!.map((q) => (q.id === id ? next : q))), id);
}

/** Rotates a placement 90° counter-clockwise about its centre. */
export function rotateRef(layout: LayoutCell, id: string): LayoutCell {
  return transformAboutCentre(layout, id, [0, -1, 1, 0]);
}

/** Mirrors a placement about its centre: "x" flips it top to bottom (across the x axis), "y" left to right. */
export function flipRef(layout: LayoutCell, id: string, axis: "x" | "y" = "x"): LayoutCell {
  return transformAboutCentre(layout, id, axis === "x" ? [1, 0, 0, -1] : [-1, 0, 0, 1]);
}

export interface ArrayRefOptions {
  /**
   * The parent's nets per copy, over the placement's own: a value may hold `{r}` (row, from 0),
   * `{c}` (column, from 0) and `{i}` (copy number, from 0, row by row), so `{ out: "out{i}" }`
   * gives every copy its own output. Without it every copy joins the nets of the original.
   */
  nets?: Record<string, string>;
  /** Names for the copies: `{r}`, `{c}`, `{i}` as above (default: `<id>_<r>_<c>`). */
  name?: string;
}

/**
 * The gap that keeps two drawings apart whatever faces what: the largest clearance of any layer
 * they draw (wide metal included), any spacing between two layers they draw, and the N-well
 * spacing of the devices in them that need more than the rule.
 */
function drawingGap(layout: LayoutCell, drawings: { shapes: LayoutRect[]; devices: LayoutCell["devices"] }[]): number {
  const rules = layout.rules;
  const shapes = drawings.flatMap((d) => d.shapes);
  const layers = new Set(shapes.map((s) => s.layer));
  const same = [...layers].map((l) => clearanceOf(rules, l, shapes.filter((s) => s.layer === l)));
  const cross = (rules.layerSpacing ?? []).filter((r) => layers.has(r.a) && layers.has(r.b)).map((r) => r.value);
  const wells = drawings.flatMap((d) => d.devices).map((d) => rules.deviceWellSpacing?.[d.device] ?? 0);
  return Math.max(0, ...same, ...cross, ...wells);
}

/** What `placeMacro` did: the placement, the access it drew to each pin, and the schematic block it stands for. */
export interface MacroPlacement extends MacroHookup {
  id: string;
  /** The schematic's block of the macro whose nets the pins took (none when no block matched). */
  block?: string;
}

/**
 * Places a saved hardened macro (`macroLayoutCell`, its stand-in library cell) and draws its access
 * (`hookUpMacro`). Its pins take the nets of the schematic's block of it, matched by port name
 * (`macroBlockNets`: the first block of the macro not placed yet, or the one `opts.id` names),
 * unless `opts.nets` gives them; the placement takes the block's name. Left without `at`, it goes
 * beside everything the layout draws, its access stubs clear. Shared by the app (Insert → Cell,
 * the Foundry tab), the CLI's `place` and MCP `patch_layout` `place_cell`.
 */
export function placeMacro(layout: LayoutCell, macro: LayoutCell, at: { x: number; y: number } | null, circuit: Pick<Circuit, "instances" | "rawSubckts"> | null, opts: PlaceOptions = {}): MacroPlacement {
  if (!macro.foundry?.macro) throw new Error(`${macro.name} is not a hardened macro. Place it as a cell (Insert → Cell).`);
  let nets = opts.nets;
  let id = opts.id;
  let block: string | undefined;
  if (!nets && circuit) {
    const placed = new Set((layout.refs ?? []).map((r) => r.id.toLowerCase()));
    const blocks = circuit.instances.filter((i): i is Extract<typeof i, { block: string }> => "block" in i && i.block.toLowerCase() === macro.name.toLowerCase());
    const inst = id ? blocks.find((i) => i.id === id) : (blocks.find((i) => !placed.has(i.id.toLowerCase())) ?? null);
    const ports = inst ? rawSubcktPorts(circuit.rawSubckts ?? [], inst.block) : null;
    if (inst && ports) {
      nets = macroBlockNets(macro, ports, inst.nets).nets;
      id ??= inst.id;
      block = inst.id;
    }
  }
  const where = at ?? placementBeside(layout, macro, MACRO_ACCESS_GAP);
  const r = placeSubcell(layout, macro, where, { ...opts, ...(id ? { id } : {}), ...(nets ? { nets } : {}) });
  const h = hookUpMacro(r.layout, r.id);
  return { ...h, id: r.id, ...(block ? { block } : {}) };
}

/** How far `placeMacro` keeps a macro from the drawing it is put beside: room for its access stubs (nm). */
const MACRO_ACCESS_GAP = 5000;

/**
 * Where `placeSubcell` should put `child` (unturned) to land to the right of everything the
 * layout draws, with its bottom on the layout's: the drawn shapes of both sides (a well can reach
 * past a cell's box) kept apart by `drawingGap`, and by at least `minGap`.
 */
export function placementBeside(layout: LayoutCell, child: LayoutCell, minGap = 0): { x: number; y: number } {
  const mine = flattenLayout(layout), theirs = flattenLayout(child);
  const gap = Math.max(minGap, drawingGap(layout, [mine, theirs]));
  const right = Math.max(layout.bbox.x2, ...mine.shapes.map((s) => s.x2));
  // How far the child's drawing reaches left of its box's corner, which placeSubcell puts at the point.
  const overhang = Math.max(0, child.bbox.x1 - Math.min(child.bbox.x1, ...theirs.shapes.map((s) => s.x1)));
  const g = gridOf(layout);
  return { x: Math.ceil((right + gap + overhang) / g) * g, y: layout.bbox.y1 };
}

/**
 * A pitch that keeps copies of a placement apart, so the array is clean as it stands: the
 * placement's drawn extent (its box, and any layer reaching past it) plus `drawingGap`. A pitch
 * of exactly the cell's size abuts the copies (cells drawn to share their rails).
 */
export function defaultRefPitch(layout: LayoutCell, id: string): { x: number; y: number } {
  const ref = findRef(layout, id);
  const box = refBounds(layout, ref);
  if (!box) return { x: 0, y: 0 };
  const g = gridOf(layout);
  const placed = flattenLayout({ ...layout, shapes: [], devices: [], refs: [ref] });
  const gap = drawingGap(layout, [placed]);
  const all = [box, ...placed.shapes];
  const x = Math.max(...all.map((s) => s.x2)) - Math.min(...all.map((s) => s.x1)) + gap;
  const y = Math.max(...all.map((s) => s.y2)) - Math.min(...all.map((s) => s.y1)) + gap;
  const up = (v: number) => Math.ceil(v / g) * g;
  return { x: up(x), y: up(y) };
}

/**
 * Copies a placement into `rows` x `cols` positions, `pitchX` / `pitchY` nm apart (the original
 * is the bottom-left one, and keeps its name). Every copy places the same library cell with the
 * same turn and mirror. The copies are real instances: LVS counts their devices, so the
 * schematic needs as many instances of the cell (or the multiplier that stands for them).
 */
export function arrayRef(layout: LayoutCell, id: string, rows: number, cols: number, pitchX: number, pitchY: number, opts: ArrayRefOptions = {}): { layout: LayoutCell; added: string[] } {
  const src = findRef(layout, id);
  const box = refBounds(layout, src);
  if (!box) throw new Error(`${id} places ${src.cell}, which is not in the layout's library. Delete ${id} and place the cell again.`);
  rows = Math.floor(rows);
  cols = Math.floor(cols);
  if (!(rows >= 1 && cols >= 1) || rows * cols < 2) throw new Error("An array needs at least two copies. Set rows and columns (for example 1 x 4).");
  if (rows * cols > 10000) throw new Error(`${rows} x ${cols} is more than 10 000 copies. Use fewer rows or columns.`);
  const g = gridOf(layout);
  const px = snapTo(pitchX, g), py = snapTo(pitchY, g);
  if ((cols > 1 && Math.abs(px) < box.x2 - box.x1) || (rows > 1 && Math.abs(py) < box.y2 - box.y1))
    throw new Error(`The pitch (${px / 1000} x ${py / 1000} µm) is smaller than ${id} (${(box.x2 - box.x1) / 1000} x ${(box.y2 - box.y1) / 1000} µm), so the copies would overlap. Use a pitch of at least the cell's size.`);
  const fill = (t: string, r: number, c: number) => t.replace(/\{r\}/g, String(r)).replace(/\{c\}/g, String(c)).replace(/\{i\}/g, String(r * cols + c));
  const taken = new Set([...(layout.refs ?? []).map((r) => r.id.toLowerCase()), ...layout.devices.map((d) => d.id.toLowerCase())]);
  const copies: LayoutRef[] = [];
  let first: LayoutRef = src;
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const nets = opts.nets ? { ...(src.nets ?? {}), ...Object.fromEntries(Object.entries(opts.nets).map(([k, v]) => [k, fill(v, r, c)])) } : src.nets;
      if (!r && !c) {
        first = { ...src, ...(nets ? { nets } : {}) };
        continue;
      }
      const name = fill(opts.name ?? `${id}_{r}_{c}`, r, c).trim();
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw new Error(`"${name}" cannot name a placed cell: start with a letter and use letters, digits and _.`);
      if (taken.has(name.toLowerCase())) throw new Error(`${layout.name} already has an instance called ${name}. Give the copies another name pattern (for example ${id}b_{r}_{c}), or delete the old array first.`);
      taken.add(name.toLowerCase());
      // A copy of a foundry cell that stands for a schematic device is a device of its own name.
      const { device: _device, ...copy } = src;
      copies.push({ ...copy, id: name, x: src.x + c * px, y: src.y + r * py, ...(nets ? { nets } : {}) });
    }
  let out = withRefs(layout, [...layout.refs!.map((q) => (q === src ? first : q)), ...copies]);
  // A hooked-up macro's copies get their own access wiring (and the original's follows new nets).
  if (hasHookups(layout, id)) {
    if (first !== src) out = rehookPlacement(layout, out, id);
    const layer = (layout.terminals ?? []).find((t) => t.device === id)?.layer;
    for (const q of copies) out = hookUpMacro(out, q.id, layer ? { layer } : {}).layout;
  }
  return { layout: out, added: copies.map((q) => q.id) };
}

/** Removes a placement (and its library cell when nothing else places it). */
export function removeRef(layout: LayoutCell, id: string): LayoutCell {
  findRef(layout, id);
  return rehookPlacement(layout, withRefs(layout, layout.refs!.filter((r) => r.id !== id)), id);
}

/** Renames a placement and changes which parent nets its cell's nets join. */
export function editRef(layout: LayoutCell, id: string, patch: { id?: string; nets?: Record<string, string> }): LayoutCell {
  const r = findRef(layout, id);
  const name = patch.id?.trim() ?? r.id;
  if (name !== r.id) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw new Error(`"${name}" cannot name a placed cell: start with a letter and use letters, digits and _.`);
    if ((layout.refs ?? []).some((q) => q !== r && q.id.toLowerCase() === name.toLowerCase()) || layout.devices.some((d) => d.id.toLowerCase() === name.toLowerCase())) throw new Error(`${layout.name} already has an instance called ${name}. Choose another name.`);
  }
  return rehookPlacement(layout, withRefs(layout, layout.refs!.map((q) => (q === r ? { ...q, id: name, ...(patch.nets ? { nets: patch.nets } : {}) } : q))), r.id, name);
}

/**
 * Puts a newer layout of a placed cell into the library (after it was edited on its own), so
 * every placement of it shows and checks the new one. Placements keep where they are.
 */
export function updateSubcell(layout: LayoutCell, child: LayoutCell): LayoutCell {
  if (!layout.library?.[child.name]) return layout;
  if (layout.library[child.name] === child) return layout;
  if (layoutLibrary(child).some((c) => c.name === layout.name)) throw new Error(`${child.name} now contains ${layout.name}, which would put ${layout.name} inside itself. Remove that placement from ${child.name}.`);
  const next = withRefs(layout, layout.refs!, { ...layout.library, [child.name]: child });
  // A newer macro may have its pins elsewhere: its placements' access is drawn again.
  return layout.refs!.filter((r) => r.cell === child.name).reduce((cur, r) => rehookPlacement(layout, cur, r.id), next);
}

/** The placement under a point (the last placed on top), or null. */
export function refAt(layout: LayoutCell, p: { x: number; y: number }): LayoutRef | null {
  const refs = layout.refs ?? [];
  for (let i = refs.length - 1; i >= 0; i--) {
    const b = refBounds(layout, refs[i]);
    if (b && p.x >= b.x1 && p.x <= b.x2 && p.y >= b.y1 && p.y <= b.y2) return refs[i];
  }
  return null;
}

/** The placements whose boxes lie entirely inside `area`. */
export function refsInside(layout: LayoutCell, area: Box): string[] {
  return (layout.refs ?? []).filter((r) => {
    const b = refBounds(layout, r);
    return !!b && b.x1 >= area.x1 && b.x2 <= area.x2 && b.y1 >= area.y1 && b.y2 <= area.y2;
  }).map((r) => r.id);
}

/** How deep the placements go (0: no sub-cells). */
export function hierarchyDepth(layout: LayoutCell): number {
  const lib = layout.library ?? {};
  return (layout.refs ?? []).reduce((d, r) => Math.max(d, lib[r.cell] ? 1 + hierarchyDepth(lib[r.cell]) : 1), 0);
}


/** Where a point of the parent lands inside a placed sub-cell (the inverse of `refPoint`). */
export function refInversePoint(ref: Pick<LayoutRef, "x" | "y" | "rot" | "mirror">, x: number, y: number): { x: number; y: number } {
  const qx = x - ref.x, qy = y - ref.y;
  // Undo the rotation, then the mirror (it was applied first).
  const [ux, uy] = ref.rot === 90 ? [qy, -qx] : ref.rot === 180 ? [-qx, -qy] : ref.rot === 270 ? [-qy, qx] : [qx, qy];
  return { x: ux + 0, y: (ref.mirror ? -uy : uy) + 0 };
}

/** A box of the parent as seen inside a placed sub-cell. */
export function refInverseBox(ref: Pick<LayoutRef, "x" | "y" | "rot" | "mirror">, b: Box): Box {
  const a = refInversePoint(ref, b.x1, b.y1), c = refInversePoint(ref, b.x2, b.y2);
  return { x1: Math.min(a.x, c.x), y1: Math.min(a.y, c.y), x2: Math.max(a.x, c.x), y2: Math.max(a.y, c.y) };
}

/**
 * Edit in place: the parent's geometry around a placement, in the placed cell's own
 * coordinates, so the sub-cell can be edited with its surroundings shown (dimmed) behind it.
 * The placement's own shapes are left out (the sub-cell draws them live).
 */
export function placementContext(parent: LayoutCell, refId: string): { shapes: LayoutRect[]; bbox: Box } | null {
  const ref = (parent.refs ?? []).find((r) => r.id === refId);
  if (!ref) return null;
  const flat = flattenLayout(parent);
  const own = `${refId}/`;
  const shapes = flat.shapes
    .filter((s) => !s.id.startsWith(own) && s.layer !== "BOUNDARY" && s.role !== "keepout")
    .map((s) => withMappedPoints(s, refInverseBox(ref, s), (x, y) => refInversePoint(ref, x, y)));
  return { shapes, bbox: refInverseBox(ref, parent.bbox) };
}

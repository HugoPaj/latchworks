// GDS (or OASIS) into the layout editor: every shape on a layer the PDK package maps to a
// layout layer becomes editable rectangles (polygons and paths split into the rectangles that
// cover them, as the editor draws them), placements stay placements, and every layer that does
// not map is reported with its shape count and what to do about it. The result is checked by
// the built-in DRC at once.
//
// Pure: used by the layout editor (app/src/model/layout-store.ts), the CLI and the tests.

import { decomposeRectilinear } from "./layout-edit.ts";
import { gdsSubset, readGds, writeGds, type GdsBox, type GdsCell, type GdsLibrary, type GdsPolygon } from "./gds.ts";
import { foundryGdsBytes, foundryStructures } from "./foundry-cells.ts";
import { subtract } from "./layout-spatial.ts";
import { deviceTextAt, flattenLayout, gdsToLayout, packageCellFor, isLayer, LAYER, LAYERS, layerTitle, layoutExtentProblem, maskLayer, newShapeId, rectilinearView, runDrc, type DrcViolation, type LayerName, type LayoutCell, type LayoutRect } from "./layout.ts";
import { isOasis, readOasis } from "./oasis.ts";
import type { Pdk } from "./pdk.ts";
import type { Box, LayoutFoundry } from "./layout.ts";

/** "81/4" */
export type GdsPair = `${number}/${number}`;
const pair = (layer: number, datatype: number): GdsPair => `${layer}/${datatype}`;

export interface GdsLayerUse {
  layer: number;
  datatype: number;
  /** Shapes (boxes, polygons, paths) and labels on it, over every cell of the file. */
  shapes: number;
  texts: number;
  cells: string[];
  /** The package's name for it, when it knows the layer (a derived or per-device layer). */
  name?: string;
  /** What to do. */
  fix: string;
}

export interface GdsImportOptions {
  /** The cell to import (default: the top cell, one nothing else places). */
  cell?: string;
  /** Read these GDS layers as these layout layers (e.g. {"81/4": "MET2"}). */
  map?: Record<string, LayerName>;
}

export interface GdsImport {
  layout: LayoutCell;
  /** The cells in the file, top cells first. */
  cells: string[];
  top: string;
  /** Layers with no layout layer: left out, with what to do. */
  unmapped: GdsLayerUse[];
  /** Layers the export makes again from the drawn ones (derived layers): left out, nothing to do. */
  regenerated: GdsLayerUse[];
  /** Polygons with slanted edges (kept as true 45° polygon shapes) and slanted paths (stored as rectangle staircases). */
  slanted: number;
  /** Structures placed as the package's own cells (a foundry cell by its GDS name, a seal ring or bond pad it draws), with how many times each is placed. */
  packageCells: { structure: string; cell: string; placed: number }[];
  /** Round-ended paths, stored with square ends. */
  roundPaths: number;
  /** Built-in DRC of the imported cell. */
  drc: DrcViolation[];
  /** One sentence for a toast or a log. */
  summary: string;
}

/** Which GDS layer pairs read as which layout layer, from the package (and the user's `map`). */
export function gdsLayerTable(pdk: Pdk, map: Record<string, LayerName> = {}) {
  const shapes = new Map<GdsPair, LayerName>();
  const texts = new Map<GdsPair, LayerName>();
  for (const l of LAYERS) {
    const m = maskLayer(pdk, l.name);
    if (!m) continue;
    shapes.set(pair(m.gds[0], m.gds[1]), l.name);
    if (m.pin) shapes.set(pair(m.pin[0], m.pin[1]), l.name);
    const lab = m.label ?? m.gds;
    texts.set(pair(lab[0], lab[1]), l.name);
  }
  const tap = pdk.layout?.tap;
  if (tap) shapes.set(pair(tap.gds[0], tap.gds[1]), "DIFF");
  for (const [k, v] of Object.entries(map)) {
    shapes.set(k as GdsPair, v);
    texts.set(k as GdsPair, v);
  }
  // Layers the export makes from the drawn ones, and the package's per-device layers, by name.
  const known = new Map<GdsPair, { name: string; derived: boolean }>();
  for (const d of pdk.layout?.derived ?? []) known.set(pair(d.gds[0], d.gds[1]), { name: d.name, derived: true });
  for (const dev of Object.values(pdk.layout?.devices ?? {})) for (const l of dev.layers ?? []) if (!known.has(pair(l.gds[0], l.gds[1]))) known.set(pair(l.gds[0], l.gds[1]), { name: l.name, derived: false });
  return { shapes, texts, known };
}

/** The boxes covering a path: one per segment; inner joints filled, the two ends extended by half the width unless flush (type 0). */
function pathBoxes(points: [number, number][], width: number, pathtype = 0): { boxes: Omit<GdsBox, "layer" | "datatype">[]; slanted: boolean } {
  const h = Math.abs(width) / 2;
  const end = pathtype === 0 ? 0 : h;
  // A slanted segment becomes an L through its corner, horizontal first.
  const pts: [number, number][] = [];
  let slanted = false;
  for (const [i, p] of points.entries()) {
    const q = points[i - 1];
    if (q && q[0] !== p[0] && q[1] !== p[1]) {
      slanted = true;
      pts.push([p[0], q[1]]);
    }
    pts.push(p);
  }
  if (pts.length === 1) return { boxes: [{ x1: pts[0][0] - h, y1: pts[0][1] - h, x2: pts[0][0] + h, y2: pts[0][1] + h }], slanted };
  const boxes: Omit<GdsBox, "layer" | "datatype">[] = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[i + 1];
    if (ax === bx && ay === by) continue;
    const e0 = i === 0 ? end : h;
    const e1 = i + 2 === pts.length ? end : h;
    const dx = Math.sign(bx - ax), dy = Math.sign(by - ay);
    const x1 = ax - dx * e0, x2 = bx + dx * e1, y1 = ay - dy * e0, y2 = by + dy * e1;
    boxes.push(dy === 0 ? { x1: Math.min(x1, x2), y1: ay - h, x2: Math.max(x1, x2), y2: ay + h } : { x1: ax - h, y1: Math.min(y1, y2), x2: ax + h, y2: Math.max(y1, y2) });
  }
  return { boxes, slanted };
}

const isSlanted = (pts: [number, number][]) => pts.some((p, i) => {
  const q = pts[(i + 1) % pts.length];
  return p[0] !== q[0] && p[1] !== q[1];
});

/** The library with polygons and paths as the rectangles the editor uses, and `map` applied. */
function toRectangles(lib: GdsLibrary, map: Record<string, LayerName>, pdk: Pdk, top?: string): { lib: GdsLibrary; slanted: number; roundPaths: number } {
  let slanted = 0;
  let roundPaths = 0;
  const target = (layer: number, datatype: number): [number, number] => {
    const to = map[pair(layer, datatype)];
    const m = to ? maskLayer(pdk, to) : null;
    return m ? m.gds : [layer, datatype];
  };
  // A cell placed whole as the package's own (gdsToLayout): its own polygons and paths are not counted (the top cell always is, as gdsLayerUse reads it).
  const scale = lib.dbUnit / 1e-9;
  const cells: GdsCell[] = lib.cells.map((c) => {
    const count = c.name === top || !packageCellFor(pdk, c, scale);
    const boxes: GdsBox[] = (c.boxes ?? []).map((b) => {
      const [layer, datatype] = target(b.layer, b.datatype);
      return { ...b, layer, datatype };
    });
    const polygons: GdsPolygon[] = [];
    for (const p of c.polygons ?? []) {
      const [layer, datatype] = target(p.layer, p.datatype);
      // A slanted (45°) polygon is kept with its true vertices; the layout stores its points.
      if (isSlanted(p.points)) {
        if (count) slanted++;
        polygons.push({ ...p, layer, datatype });
        continue;
      }
      for (const b of decomposeRectilinear(p.points.map(([x, y]) => ({ x, y })))) boxes.push({ layer, datatype, ...b });
    }
    for (const p of c.paths ?? []) {
      const [layer, datatype] = target(p.layer, p.datatype);
      if (p.pathtype === 1 && count) roundPaths++;
      const r = pathBoxes(p.points, p.width, p.pathtype);
      if (r.slanted && count) slanted++;
      for (const b of r.boxes) boxes.push({ layer, datatype, ...b });
    }
    const texts = (c.texts ?? []).map((t) => {
      const [layer, texttype] = target(t.layer, t.texttype);
      return { ...t, layer, texttype };
    });
    return { name: c.name, boxes, texts, ...(polygons.length ? { polygons } : {}), ...(c.refs?.length ? { refs: c.refs } : {}) };
  });
  return { lib: { ...lib, cells }, slanted, roundPaths };
}

/** The cells of a library, the top ones (placed by nothing) first. */
export function gdsCells(lib: GdsLibrary): string[] {
  const placed = new Set(lib.cells.flatMap((c) => (c.refs ?? []).map((r) => r.cell)));
  return [...lib.cells.filter((c) => !placed.has(c.name)).reverse(), ...lib.cells.filter((c) => placed.has(c.name))].map((c) => c.name);
}

/** Reads a GDSII or OASIS stream. */
export const readLayoutStream = (bytes: Uint8Array): GdsLibrary => (isOasis(bytes) ? readOasis(bytes) : readGds(bytes));

/** The layers of `lib` used under `top` (and the cells it places), and which of them the package maps. */
export function gdsLayerUse(lib: GdsLibrary, pdk: Pdk, opts: GdsImportOptions = {}): { unmapped: GdsLayerUse[]; regenerated: GdsLayerUse[] } {
  const { shapes, texts, known } = gdsLayerTable(pdk, opts.map);
  const byName = new Map(lib.cells.map((c) => [c.name, c]));
  const top = opts.cell ?? gdsCells(lib)[0];
  const seen = new Set<string>();
  // A cell the package declares or draws is placed as the package's own (gdsToLayout): its layers are the package's business.
  const scale = lib.dbUnit / 1e-9;
  const visit = (name: string) => {
    if (seen.has(name) || (name !== top && packageCellFor(pdk, byName.get(name), scale))) return;
    seen.add(name);
    for (const r of byName.get(name)?.refs ?? []) visit(r.cell);
  };
  visit(top);
  const use = new Map<GdsPair, GdsLayerUse>();
  const note = (layer: number, datatype: number, cell: string, text: boolean) => {
    const k = pair(layer, datatype);
    if (text ? texts.has(k) || shapes.has(k) : shapes.has(k)) return;
    const u = use.get(k) ?? { layer, datatype, shapes: 0, texts: 0, cells: [], fix: "" };
    if (text) u.texts++;
    else u.shapes++;
    if (!u.cells.includes(cell)) u.cells.push(cell);
    use.set(k, u);
  };
  for (const name of seen) {
    const c = byName.get(name);
    if (!c) continue;
    for (const s of [...(c.boxes ?? []), ...(c.polygons ?? []), ...(c.paths ?? [])]) note(s.layer, s.datatype, name, false);
    // A device's recognition text is kept as drawn, or made again at export (an inductor's): not a lost label.
    for (const t of c.texts ?? []) if (!deviceTextAt(pdk, t.layer, t.texttype, t.text)) note(t.layer, t.texttype, name, true);
  }
  const unmapped: GdsLayerUse[] = [];
  const regenerated: GdsLayerUse[] = [];
  const layers = LAYERS.filter((l) => maskLayer(pdk, l.name)).map((l) => layerTitle(pdk, l.name)).join(", ");
  for (const u of [...use.values()].sort((a, b) => a.layer - b.layer || a.datatype - b.datatype)) {
    const k = pair(u.layer, u.datatype);
    const what = `${u.shapes ? `${u.shapes} shape${u.shapes === 1 ? "" : "s"}` : ""}${u.shapes && u.texts ? " and " : ""}${u.texts ? `${u.texts} label${u.texts === 1 ? "" : "s"}` : ""}`;
    const kn = known.get(k);
    if (kn?.derived) {
      regenerated.push({ ...u, name: kn.name, fix: `Nothing to do: ${kn.name} (${k}) is made again from the drawn layers when the layout is exported, so its ${what} ${u.shapes + u.texts === 1 ? "was" : "were"} left out.` });
      continue;
    }
    const kept = u.shapes ? `its ${u.shapes} shape${u.shapes === 1 ? " is" : "s are"} kept as drawn and exported unchanged, but cannot be edited` : "";
    const dropped = u.texts ? `its ${u.texts} label${u.texts === 1 ? " was" : "s were"} left out` : "";
    const fate = [kept, dropped].filter(Boolean).join("; ");
    unmapped.push({
      ...u,
      ...(kn ? { name: kn.name } : {}),
      fix: kn
        ? `${kn.name} (${k}) is a layer Latchworks draws only around the devices it generates; ${fate}. Map it to a layout layer here if you need to edit it.`
        : `${k} is not one of the ${pdk.manifest.name} layout layers (${layers}); ${fate}. Map it to a layout layer here (CLI: --map ${k}=MET2) to edit it.`,
    });
  }
  return { unmapped, regenerated };
}

const overlapsBox = (a: Box, b: Box) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;

/**
 * Marks the diffusion that ties a well or the substrate (role "tap"), which a GDS does not say
 * where the package has no tap layer of its own: diffusion with a contact, of the well's own type
 * (in an N-well, N+: not under P+, and under N+ where the package draws N+; outside, under P+) and,
 * outside a well, no gate over it. N+ in an N-well ties the well under a gate too: a MOS
 * varactor's diffusion, as extraction reads it. The tap-distance check counts only marked ties.
 */
export function markTaps(layout: LayoutCell): LayoutCell {
  const of = (l: LayerName) => layout.shapes.filter((s) => s.layer === l);
  const [wells, polys, cuts, nimp, pimp] = [of("NWELL"), of("POLY"), of("CONT"), of("NIMP"), of("PIMP")];
  const centre = (b: Box) => ({ x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2 });
  const inside = (b: Box, p: { x: number; y: number }) => p.x >= b.x1 && p.x <= b.x2 && p.y >= b.y1 && p.y <= b.y2;
  let changed = false;
  const shapes = layout.shapes.map((d) => {
    if (d.layer !== "DIFF" || d.role || !cuts.some((c) => overlapsBox(c, d))) return d;
    const inWell = wells.some((w) => inside(w, centre(d)));
    const underP = pimp.some((x) => inside(x, centre(d)));
    const underN = nimp.some((x) => inside(x, centre(d)));
    const gated = polys.some((p) => overlapsBox(p, d));
    const tie = inWell ? !underP && (underN || !nimp.length) : underP && !gated;
    if (!tie) return d;
    changed = true;
    return { ...d, role: "tap" as const };
  });
  const library = layout.library ? Object.fromEntries(Object.entries(layout.library).map(([k, v]) => [k, markTaps(v)])) : undefined;
  return changed || library ? { ...layout, shapes, ...(library ? { library } : {}) } : layout;
}

/**
 * Resistor bodies. A GDS marks a resistor's body with a layer of the package's own (SKY130's
 * poly.res, `around: "body"` on a resistor in `layout.devices`) over poly that runs on into its
 * heads; the layout marks it with RES over a body piece of its own. So each such marker becomes a
 * RES shape and the poly under it is cut at its edges: extraction then finds the resistor between
 * its heads instead of reading its poly as a wire.
 */
export function markResistorBodies(layout: LayoutCell, pdk: Pdk): LayoutCell {
  const names = new Set<string>();
  for (const [id, d] of Object.entries(pdk.layout?.devices ?? {})) {
    if (pdk.devices.find((x) => x.id === id)?.kind !== "resistor") continue;
    // Only a marker drawn exactly on the body: one grown past it or across it (GF180MCU's SAB)
    // would cut the poly short of the heads.
    for (const l of d.layers ?? []) if (l.around === "body" && !l.grow && !l.across) names.add(l.name);
  }
  if (!names.size) return layout;
  const library = layout.library ? Object.fromEntries(Object.entries(layout.library).map(([k, v]) => [k, markResistorBodies(v, pdk)])) : undefined;
  // A body carries several of the package's markers (IHP's RES, EXTBlock and PolyRes): markers
  // that overlap are one body, where they all coincide.
  const bodies: Box[] = [];
  for (const m of (layout.markers ?? []).filter((m) => names.has(m.name))) {
    const k = bodies.findIndex((b) => overlapsBox(b, m));
    if (k < 0) bodies.push({ x1: m.x1, y1: m.y1, x2: m.x2, y2: m.y2 });
    else bodies[k] = { x1: Math.max(bodies[k].x1, m.x1), y1: Math.max(bodies[k].y1, m.y1), x2: Math.min(bodies[k].x2, m.x2), y2: Math.min(bodies[k].y2, m.y2) };
  }
  if (!bodies.length) return library ? { ...layout, library } : layout;
  const shapes: LayoutRect[] = [];
  for (const s of layout.shapes) {
    const over = s.layer === "POLY" && !s.points ? bodies.filter((b) => overlapsBox(b, s)) : [];
    if (!over.length) {
      shapes.push(s);
      continue;
    }
    let rest: Box[] = [{ x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 }];
    for (const b of over) {
      rest = rest.flatMap((r) => subtract(r, b));
      shapes.push({ ...s, id: newShapeId("g"), x1: Math.max(s.x1, b.x1), y1: Math.max(s.y1, b.y1), x2: Math.min(s.x2, b.x2), y2: Math.min(s.y2, b.y2) });
    }
    for (const r of rest) if (r.x2 > r.x1 && r.y2 > r.y1) shapes.push({ ...s, id: newShapeId("g"), ...r });
  }
  for (const b of bodies) shapes.push({ id: newShapeId("g"), layer: "RES", x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2, role: "marker" });
  return { ...layout, shapes, ...(library ? { library } : {}) };
}

/**
 * Pins from labels, on layers where the package has no pin datatype (the label alone marks a
 * pin, as Magic and KLayout read it): the smallest shape of the label's layer under it.
 */
export function pinsFromLabels(layout: LayoutCell, pdk: Pdk): LayoutCell {
  const library = layout.library ? Object.fromEntries(Object.entries(layout.library).map(([k, v]) => [k, pinsFromLabels(v, pdk)])) : undefined;
  const pins = [...layout.pins];
  for (const t of layout.labels) {
    if (maskLayer(pdk, t.layer)?.pin || pins.some((p) => p.layer === t.layer && p.name === t.text)) continue;
    const under = layout.shapes
      .filter((s) => s.layer === t.layer && t.x >= s.x1 && t.x <= s.x2 && t.y >= s.y1 && t.y <= s.y2)
      .sort((a, b) => (a.x2 - a.x1) * (a.y2 - a.y1) - (b.x2 - b.x1) * (b.y2 - b.y1))[0];
    if (under) pins.push({ name: t.text, net: t.text, layer: t.layer, x1: under.x1, y1: under.y1, x2: under.x2, y2: under.y2 });
  }
  if (pins.length === layout.pins.length && !library) return layout;
  return { ...layout, pins, ports: [...new Set([...layout.ports, ...pins.map((p) => p.net)])], ...(library ? { library } : {}) };
}

/** Imports a GDSII or OASIS stream as a layout cell of `pdk`, with what could not be read and the DRC result. */
export function importGds(bytes: Uint8Array, pdk: Pdk, opts: GdsImportOptions = {}): GdsImport {
  const lib = readLayoutStream(bytes);
  if (!lib.cells.length) throw new Error("The file has no cells. Export it again from the tool that made it.");
  const cells = gdsCells(lib);
  const top = opts.cell ?? cells[0];
  if (!lib.cells.some((c) => c.name === top)) throw new Error(`The file has no cell called ${top}. Its cells: ${cells.slice(0, 12).join(", ")}${cells.length > 12 ? ", …" : ""}.`);
  for (const [k, v] of Object.entries(opts.map ?? {})) {
    if (!/^\d+\/\d+$/.test(k)) throw new Error(`"${k}" is not a GDS layer: write layer/datatype, like 81/4.`);
    if (!LAYER[v] || !maskLayer(pdk, v)) throw new Error(`${v} is not a ${pdk.manifest.name} layout layer. Use one of: ${LAYERS.filter((l) => maskLayer(pdk, l.name)).map((l) => l.name).join(", ")}.`);
  }
  const { unmapped, regenerated } = gdsLayerUse(lib, pdk, { ...opts, cell: top });
  const flat = toRectangles(lib, opts.map ?? {}, pdk, top);
  const read = markResistorBodies(pinsFromLabels(gdsToLayout(writeGds(flat.lib), pdk, { cell: top, keepUnmapped: true }), pdk), pdk);
  const layout = pdk.layout?.tap ? read : markTaps(read);
  // A database unit or coordinates past any die (a damaged file): said before the DRC steps over it.
  const far = layoutExtentProblem(layout);
  if (far) throw new Error(`${top} reads ${far.replace(/^That would put the layout at /, "at ").replace(/: give a smaller move or points nearer the cell\.$/, "")}: check the file's database unit and coordinates, then export it again.`);
  const drc = runDrc(layout);
  const n = layout.shapes.length;
  const placedCells = new Map<string, { cell: string; placed: number }>();
  const countPlaced = (l: LayoutCell, seen: string[]) => {
    for (const r of l.refs ?? []) {
      const child = l.library?.[r.cell];
      if (child?.foundry) placedCells.set(r.cell, { cell: child.foundry.cell, placed: (placedCells.get(r.cell)?.placed ?? 0) + 1 });
      else if (child && !seen.includes(r.cell)) countPlaced(child, [...seen, r.cell]);
    }
  };
  countPlaced(layout, [layout.name]);
  const packageCells = [...placedCells].map(([structure, v]) => ({ structure, ...v })).sort((a, b) => a.structure.localeCompare(b.structure));
  const placedTotal = packageCells.reduce((a, f) => a + f.placed, 0);
  const kept = unmapped.reduce((a, u) => a + u.shapes, 0);
  const left = unmapped.reduce((a, u) => a + u.texts, 0);
  const summary = [
    `Imported ${top}: ${n} shape${n === 1 ? "" : "s"}${layout.refs?.length ? `, ${layout.refs.length} placed cell${layout.refs.length === 1 ? "" : "s"}` : ""}`,
    placedTotal ? `${placedTotal} cell${placedTotal === 1 ? "" : "s"} placed as the package's own (${packageCells.map((f) => (f.placed > 1 ? `${f.structure} ×${f.placed}` : f.structure)).join(", ")})` : "",
    kept ? `${kept} shape${kept === 1 ? "" : "s"} on unmapped layers kept as drawn (not editable)` : "",
    left ? `${left} label${left === 1 ? "" : "s"} on unmapped layers left out` : "",
    flat.slanted ? `${flat.slanted} slanted polygon${flat.slanted === 1 ? "" : "s"} or path${flat.slanted === 1 ? "" : "s"} (polygons kept at their true angles, paths as rectangle staircases)` : "",
    drc.length ? `DRC: ${drc.length} violation${drc.length === 1 ? "" : "s"} (open the DRC list to fix them)` : "DRC clean",
  ].filter(Boolean).join("; ");
  return { layout, cells, top, unmapped, regenerated, slanted: flat.slanted, packageCells, roundPaths: flat.roundPaths, drc, summary: `${summary}.` };
}

/**
 * A foundry cell's real geometry, read from its installed GDS onto the layout layers, for
 * viewing it (read-only) when descending into a placement. Throws, saying what to do, when the
 * file is not loaded.
 */
export function foundryCellView(pdk: Pdk, f: Pick<LayoutFoundry, "file" | "structure">): LayoutCell {
  const bytes = foundryGdsBytes(pdk.id, f.file);
  if (!bytes) throw new Error(`The foundry cell ${f.structure} needs ${f.file} from the ${pdk.id} package, which is not installed. Reinstall the PDK (or run \`npm run setup ${pdk.id}\`), then open it again.`);
  return importGds(gdsSubset(bytes, [f.structure]), pdk, { cell: f.structure }).layout;
}

const geometryCache = new WeakMap<Uint8Array, Map<string, LayoutCell>>();
const drawnGeometryCache = new WeakMap<GdsCell, LayoutCell>();

/**
 * A foundry cell's real mask geometry on the layout layers, flattened and in rectangles, in the
 * cell's own coordinates: what the foundry decks see where a layout shows the cell's keep-out.
 * Cached per structure of the loaded file; null when its GDS file is not loaded (a drawn cell,
 * such as a seal ring, always has its geometry).
 */
export function foundryCellGeometry(pdk: Pdk, f: Pick<LayoutFoundry, "file" | "structure" | "drawn">): LayoutCell | null {
  const bytes = f.drawn ? null : foundryGdsBytes(pdk.id, f.file);
  if (!f.drawn && !bytes) return null;
  const byStructure = bytes ? (geometryCache.get(bytes) ?? new Map<string, LayoutCell>()) : null;
  if (bytes) geometryCache.set(bytes, byStructure!);
  const hit = f.drawn ? drawnGeometryCache.get(f.drawn) : byStructure!.get(f.structure);
  if (hit) return hit;
  const cells = foundryStructures(pdk.id, f);
  // Dummy fill the cell already holds counts as its layer's metal for density and fill (the decks count filler layers too).
  const fill: Record<string, LayerName> = {};
  for (const [l, r] of Object.entries(pdk.layout?.density ?? {})) if (r.fill?.gds && isLayer(l)) fill[pair(r.fill.gds[0], r.fill.gds[1])] = l;
  const flat = toRectangles({ name: "foundry", userUnit: 0.001, dbUnit: 1e-9, cells }, fill, pdk, f.structure);
  const layout = rectilinearView(flattenLayout(gdsToLayout(writeGds(flat.lib), pdk, { cell: f.structure })));
  if (f.drawn) drawnGeometryCache.set(f.drawn, layout);
  else byStructure!.set(f.structure, layout);
  return layout;
}

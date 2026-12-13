// A package's foundry standard-cell library for the digital flow (docs/digital-foundry-flow.md):
// the cells read from the foundry's LEF onto the package's layout layers, the pin-access table
// (for every cell and row orientation, up to three patterns that reach every signal pin with a
// via and a landing on the first routing layer, all clear of each other and of the cell's
// obstructions), the row-level selection of one pattern per placed cell, and the Phase 0
// qualification layout that places every cell in every orientation beside abutting neighbours.
// Pure: no Node or DOM, no PDK names; everything process-specific comes from `layout.stdCells`.
// Deterministic: sorted lists, integer nm, no locale or Map-order dependence.

import { parseLefMacros, type LefDirection, type LefMacro, type LefUse } from "./macro-char.ts";
import type { Pdk, PdkStdCellConfig, PdkStdCellRouteLayer } from "./pdk.ts";
import { CUT_LINKS, deriveRules, isLayer, METAL_STACK, spacingBetween, type Box, type DrcRules, type LayerName, type LayoutCell, type LayoutPin, type LayoutRect, type LayoutRef } from "./layout-types.ts";
import { sha256HexText } from "./sha256.ts";
import { pushViaStack } from "./layout-via-stack.ts";
import { cmp } from "./digital-util.ts";

// ---------- library ----------

export type StdCellRole = "logic" | "tap" | "endcap" | "fill" | "decap" | "tie_hi" | "tie_lo" | "antenna" | "delay" | "clock_buffer" | "buffer";
/** Row orientations (DEF): N as drawn, FN mirrored left-right, FS mirrored top-bottom (a flipped row), S turned half. */
export type RowOrientation = "N" | "FN" | "FS" | "S";
export const ROW_ORIENTATIONS: RowOrientation[] = ["N", "FN", "FS", "S"];

export interface StdCellShape extends Box {
  layer: LayerName;
}

export interface StdCellPin {
  name: string;
  direction: LefDirection;
  use: LefUse;
  /** Not a supply or ground: the router reaches it through the pin-access table. */
  signal: boolean;
  shapes: StdCellShape[];
}

export interface StdCellMaster {
  name: string;
  role: StdCellRole;
  cellClass: string;
  /** nm, lower-left at (0, 0). */
  width: number;
  height: number;
  /** Width in placement sites. */
  sites: number;
  symmetry: string[];
  site?: string;
  pins: StdCellPin[];
  obs: StdCellShape[];
  /** LEF layers this cell uses that the package does not map (their geometry is left out). */
  unmappedLayers: string[];
}

export interface StdCellLibrary {
  libraryName: string;
  pdkId: string;
  config: PdkStdCellConfig;
  site: { name: string; width: number; height: number };
  grid: number;
  /** Sorted by name. */
  cells: StdCellMaster[];
  /** Macros the library cannot use (not one site high, not a whole number of sites wide), with why. */
  skipped: { cell: string; reason: string }[];
  warnings: string[];
  /** SHA-256 over the library name, the site and every cell as read (canonical JSON). */
  cellLibraryHash: string;
}

/** JSON with object keys sorted at every level: the same text for the same value on every computer. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort(cmp);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

/** Code-unit order: the same on every computer (no locale-dependent comparison). */

/** LEF layer name (any case) -> layout layer, from `pdk.layout.layers[*].name`; a layout layer's own name also resolves. */
export function lefLayerMap(pdk: Pick<Pdk, "layout">): Record<string, LayerName> {
  const out: Record<string, LayerName> = {};
  const layers = pdk.layout?.layers ?? {};
  for (const key of Object.keys(layers).sort(cmp)) {
    if (!isLayer(key)) continue;
    const n = layers[key].name?.toLowerCase();
    if (n && out[n] === undefined) out[n] = key;
  }
  for (const key of Object.keys(layers).sort(cmp)) if (isLayer(key) && out[key.toLowerCase()] === undefined) out[key.toLowerCase()] = key;
  return out;
}

const inList = (name: string, list: (string | undefined)[] | undefined) => !!list?.some((c) => c === name);

/** The role of a cell: the package's lists first, then the LEF class. */
export function stdCellRole(name: string, cellClass: string, cfg: PdkStdCellConfig): StdCellRole {
  if (name === cfg.tapCell) return "tap";
  if (name === cfg.endcapLeft || name === cfg.endcapRight) return "endcap";
  if (inList(name, cfg.fillCells)) return "fill";
  if (inList(name, cfg.decapCells)) return "decap";
  if (name === cfg.tieHiCell) return "tie_hi";
  if (name === cfg.tieLoCell) return "tie_lo";
  if (name === cfg.antennaDiodeCell) return "antenna";
  if (inList(name, cfg.delayCells)) return "delay";
  if (inList(name, cfg.clockBufferCells)) return "clock_buffer";
  if (inList(name, cfg.bufferCells)) return "buffer";
  const c = cellClass.toUpperCase();
  if (c.startsWith("ENDCAP")) return "endcap";
  if (c === "CORE WELLTAP") return "tap";
  if (c === "CORE SPACER") return "fill";
  if (c === "CORE TIEHIGH") return "tie_hi";
  if (c === "CORE TIELOW") return "tie_lo";
  if (c === "CORE ANTENNACELL") return "antenna";
  return "logic";
}

const um = (v: number) => Math.round(v * 1000);

/**
 * The package's standard-cell library from its LEF: every MACRO (`parseLefMacros`), its layers
 * resolved through `pdk.layout.layers`, its role, its size in nm and sites, and the library's
 * hash. A macro that is not one site high or not a whole number of sites wide is skipped with why.
 */
export function buildStdCellLibrary(lefText: string, config: PdkStdCellConfig, pdk: Pick<Pdk, "id" | "layout">, opts: { cells?: Iterable<string> } = {}): StdCellLibrary {
  const only = opts.cells ? new Set(opts.cells) : null;
  const map = lefLayerMap(pdk);
  const grid = pdk.layout?.grid && pdk.layout.grid > 0 ? pdk.layout.grid : 5;
  const site = { name: config.site.name, width: config.site.width, height: config.site.height };
  if (!(site.width > 0 && site.height > 0)) throw new Error(`The package's standard-cell site ${site.name} has no size. Give layout.stdCells.site a width and height in nm.`);
  const warnings: string[] = [];
  const skipped: { cell: string; reason: string }[] = [];
  const cells: StdCellMaster[] = [];
  const macros = [...parseLefMacros(lefText)].filter((m) => !only || only.has(m.name)).sort((a, b) => cmp(a.name, b.name));
  const seen = new Set<string>();
  for (const m of macros) {
    if (seen.has(m.name)) {
      warnings.push(`${m.name} is defined twice in the LEF; the first definition is used. Remove the duplicate from the file.`);
      continue;
    }
    seen.add(m.name);
    const master = readMacro(m, config, map);
    if (master.height !== site.height) {
      skipped.push({ cell: m.name, reason: `${m.name} is ${master.height} nm high, not one ${site.name} site (${site.height} nm). Leave it out of the library or give the package a site it fits.` });
      continue;
    }
    if (master.width <= 0 || master.width % site.width !== 0) {
      skipped.push({ cell: m.name, reason: `${m.name} is ${master.width} nm wide, not a whole number of ${site.name} sites (${site.width} nm). Check its SIZE in the LEF.` });
      continue;
    }
    if (master.unmappedLayers.length)
      warnings.push(`${m.name} uses LEF layer${master.unmappedLayers.length > 1 ? "s" : ""} ${master.unmappedLayers.join(", ")}, which the package does not map; that geometry is left out. Add the layer's name to layout.layers in pdk.json if the router must see it.`);
    cells.push(master);
  }
  const cellLibraryHash = sha256HexText(canonicalJson({ libraryName: config.libraryName, site, cells }));
  return { libraryName: config.libraryName, pdkId: pdk.id, config, site, grid, cells, skipped, warnings, cellLibraryHash };
}

function readMacro(m: LefMacro, cfg: PdkStdCellConfig, map: Record<string, LayerName>): StdCellMaster {
  const unmapped = new Set<string>();
  const shape = (r: { layer: string; x1: number; y1: number; x2: number; y2: number }): StdCellShape | null => {
    const layer = map[r.layer.toLowerCase()];
    if (!layer) {
      unmapped.add(r.layer);
      return null;
    }
    return { layer, x1: um(r.x1 + m.origin.x), y1: um(r.y1 + m.origin.y), x2: um(r.x2 + m.origin.x), y2: um(r.y2 + m.origin.y) };
  };
  const shapes = (rs: LefMacro["obs"]) => rs.map(shape).filter((s): s is StdCellShape => !!s);
  const width = um(m.size.width), height = um(m.size.height);
  const pins = [...m.pins]
    .sort((a, b) => cmp(a.name, b.name))
    .map((p) => ({ name: p.name, direction: p.direction, use: p.use, signal: p.use !== "POWER" && p.use !== "GROUND", shapes: shapes(p.ports) }));
  return {
    name: m.name,
    role: stdCellRole(m.name, m.cellClass, cfg),
    cellClass: m.cellClass,
    width,
    height,
    sites: cfg.site.width > 0 ? width / cfg.site.width : 0,
    symmetry: [...m.symmetry],
    ...(m.site ? { site: m.site } : {}),
    pins,
    obs: shapes(m.obs),
    unmappedLayers: [...unmapped].sort(cmp),
  };
}

/**
 * The output pin of the package's tie cell for a constant: `tieHiPort` / `tieLoPort` when given,
 * else the only signal output, else (one cell with both outputs) the one whose name says it.
 */
export function tieCellPort(cell: Pick<StdCellMaster, "pins">, value: "0" | "1", cfg: Pick<PdkStdCellConfig, "tieHiPort" | "tieLoPort">): string | undefined {
  const outs = cell.pins.filter((p) => p.signal && p.direction === "OUTPUT").map((p) => p.name);
  const named = value === "1" ? cfg.tieHiPort : cfg.tieLoPort;
  if (named) return outs.includes(named) ? named : undefined;
  if (outs.length <= 1) return outs[0];
  const want = value === "1" ? /^(hi|high|one|h|tiehi|vdd)$/i : /^(lo|low|zero|l|tielo|vss)$/i;
  return outs.find((o) => want.test(o)) ?? outs.find((o) => (value === "1" ? /hi|one/i : /lo|zero/i).test(o)) ?? outs[0];
}

/**
 * The cells a package lets the flow place: once it lists `qualifiedCells`, those and the cells it
 * names for a role (tap, end caps, fillers, decaps, ties, antenna diode, delay, clock and plain
 * buffers), sorted; null while it qualified none (every cell of the LEF, with a warning per use).
 */
export function usableStdCells(cfg: PdkStdCellConfig): string[] | null {
  if (!cfg.qualifiedCells.length) return null;
  const named = [cfg.tapCell, cfg.endcapLeft, cfg.endcapRight, cfg.tieHiCell, cfg.tieLoCell, cfg.antennaDiodeCell, ...cfg.fillCells, ...cfg.decapCells, ...cfg.delayCells, ...cfg.clockBufferCells, ...cfg.bufferCells];
  return [...new Set([...cfg.qualifiedCells, ...named.filter((c): c is string => !!c)])].sort(cmp);
}

/** The orientations a cell may be placed in a row: N always, FS with X symmetry, FN with Y, S with both (all four when the LEF declares none). */
export function allowedOrientations(cell: Pick<StdCellMaster, "symmetry">): RowOrientation[] {
  const s = cell.symmetry;
  if (!s.length) return [...ROW_ORIENTATIONS];
  const x = s.includes("X"), y = s.includes("Y");
  return ROW_ORIENTATIONS.filter((o) => o === "N" || (o === "FS" && x) || (o === "FN" && y) || (o === "S" && x && y));
}

/** A box of a W x H cell in an orientation, in the oriented cell's own coordinates (lower-left at 0, 0). */
export function orientBox<T extends Box>(b: T, o: RowOrientation, w: number, h: number): T {
  const fx = o === "FN" || o === "S", fy = o === "FS" || o === "S";
  return { ...b, x1: fx ? w - b.x2 : b.x1, x2: fx ? w - b.x1 : b.x2, y1: fy ? h - b.y2 : b.y1, y2: fy ? h - b.y1 : b.y2 };
}

// ---------- geometry helpers ----------

const overlapsBox = (a: Box, b: Box) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
const grow = (b: Box, dx: number, dy: number): Box => ({ x1: b.x1 - dx, y1: b.y1 - dy, x2: b.x2 + dx, y2: b.y2 + dy });
const plain = (b: Box): Box => ({ x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2 });
const shift = (b: Box, dx: number): Box => ({ x1: b.x1 + dx, y1: b.y1, x2: b.x2 + dx, y2: b.y2 });

function subtractBox(a: Box, b: Box): Box[] {
  if (!overlapsBox(a, b)) return [a];
  const out: Box[] = [];
  if (a.y1 < b.y1) out.push({ x1: a.x1, y1: a.y1, x2: a.x2, y2: b.y1 });
  if (b.y2 < a.y2) out.push({ x1: a.x1, y1: b.y2, x2: a.x2, y2: a.y2 });
  const y1 = Math.max(a.y1, b.y1), y2 = Math.min(a.y2, b.y2);
  if (a.x1 < b.x1) out.push({ x1: a.x1, y1, x2: b.x1, y2 });
  if (b.x2 < a.x2) out.push({ x1: b.x2, y1, x2: a.x2, y2 });
  return out;
}

/** Whether the union of `rects` covers `b` completely. */
function covered(b: Box, rects: Box[]): boolean {
  let rest: Box[] = [b];
  for (const r of rects) {
    rest = rest.flatMap((p) => subtractBox(p, r));
    if (!rest.length) return true;
  }
  return !rest.length;
}

/** Edge-to-edge distance (corner to corner where they are diagonal), rounded down; -1 when the boxes touch or overlap. */
function distance(a: Box, b: Box): number {
  const dx = Math.max(0, b.x1 - a.x2, a.x1 - b.x2);
  const dy = Math.max(0, b.y1 - a.y2, a.y1 - b.y2);
  if (dx === 0 && dy === 0) return -1;
  if (dx === 0) return dy;
  if (dy === 0) return dx;
  return Math.floor(Math.sqrt(dx * dx + dy * dy));
}

/** Clear when the distance is at least `sp` (exact for diagonal corners too). */
function clear(a: Box, b: Box, sp: number): boolean {
  const dx = Math.max(0, b.x1 - a.x2, a.x1 - b.x2);
  const dy = Math.max(0, b.y1 - a.y2, a.y1 - b.y2);
  if (dx === 0 && dy === 0) return sp <= 0 && !overlapsBox(a, b);
  return dx * dx + dy * dy >= sp * sp;
}

const snap = (v: number, g: number) => Math.round(v / g) * g;

// ---------- pin-access table ----------

export interface PinAccessPoint {
  pin: string;
  /** Centre of the cut, in the oriented cell's coordinates (nm). */
  x: number;
  y: number;
  /** On a track of the first routing layer (else the pin's centre, snapped to the grid). */
  onTrack: boolean;
  /** How the landing was lengthened along its track to reach the layer's minimum area. */
  extension: "none" | "plus" | "minus" | "center";
  cut: Box;
  /** The landing on the first routing layer. */
  pad: Box;
  /**
   * The pin is drawn on the first routing layer itself (a foundry cell's pin on metal): the
   * landing sits on the pin's own metal and there is no cut (`cut` then repeats `pad`).
   */
  direct?: boolean;
  score: number;
}

export interface PinAccessPattern {
  index: number;
  /** One per signal pin, sorted by pin. */
  points: PinAccessPoint[];
  score: number;
  /** Room between the pattern's shapes and the cell's left and right edges (nm). */
  left: number;
  right: number;
}

export interface PinAccessEntry {
  cell: string;
  orientation: RowOrientation;
  width: number;
  height: number;
  patterns: PinAccessPattern[];
  /** The cell's own shapes on the cut and first routing layers (obstructions, supply pins, rails), oriented: what a neighbour's pattern must clear. */
  obstacles: StdCellShape[];
}

export interface PinAccessDrop {
  cell: string;
  orientation: RowOrientation;
  pin?: string;
  reason: string;
}

export interface PinAccessTable {
  schema: 1;
  libraryName: string;
  cellLibraryHash: string;
  pinAccessLayer: LayerName;
  accessViaLayer: LayerName;
  firstRouteLayer: LayerName;
  track: { direction: "H" | "V"; pitch: number; offset: number };
  siteWidth: number;
  /** Sorted by cell, then orientation. */
  entries: PinAccessEntry[];
  /** Cells without signal pins (fill, taps, end caps, decaps): nothing to reach. */
  noAccessCells: string[];
  /** Cells left out because an orientation the placer may use has no legal pattern, with why and what to do. */
  droppedCells: PinAccessDrop[];
  /** SHA-256 of the table without this field (`pinAccessTableHash`). */
  hash: string;
}

/** Up to this many patterns per cell and orientation. */
export const MAX_PATTERNS = 3;
const MAX_CANDIDATES = 12;
const MAX_OFFTRACK_CANDIDATES = 72;
const MAX_SOLUTIONS = 48;
const NODE_BUDGET = 40000;
const MARGIN_CAP = 200;

interface Enclosure {
  value: number;
  ends: number;
}

/** The largest enclosure the package asks of `outer` around `cut` (rules restricted to devices or taps left out). */
function enclosureOf(rules: DrcRules, cut: LayerName, outer: LayerName): Enclosure {
  let value = 0, ends = 0;
  for (const r of rules.minEnclosure) {
    if (r.inner !== cut || !r.outer.includes(outer) || r.only) continue;
    if (r.where && r.where !== outer) continue;
    value = Math.max(value, r.value);
    ends = Math.max(ends, r.ends ?? r.value);
  }
  return { value, ends: Math.max(ends, value) };
}

const layerLabel = (pdk: Pick<Pdk, "layout">, l: LayerName) => pdk.layout?.layers?.[l]?.name ?? l;

interface AccessContext {
  rules: DrcRules;
  g: number;
  cfg: PdkStdCellConfig;
  pinL: LayerName;
  cutL: LayerName;
  routeL: LayerName;
  route: PdkStdCellRouteLayer;
  trackOffset: number;
  cross?: { pitch: number; offset: number };
  /**
   * The router's landing on the first routing layer at a via to the layer above (as
   * `routerStack` draws it: the larger of both cuts' sizes and end enclosures, at least a wire):
   * a landing whose cut is off the cross tracks must hold one of these on a cross track.
   */
  upPad?: { along: number; across: number };
  cut: number;
  encPin: Enclosure;
  encRoute: Enclosure;
  minArea: number;
  minWidth: number;
  cutSp: number;
  names: { pin: string; cut: string; route: string };
}

function accessContext(lib: StdCellLibrary, pdk: Pdk, rules = deriveRules(pdk)): AccessContext {
  const cfg = lib.config;
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const pinL = cfg.pinAccessLayer, cutL = cfg.accessViaLayer, routeL = cfg.firstRouteLayer;
  const route = cfg.routeLayers.find((l) => l.layer === routeL);
  if (!route) throw new Error(`layout.stdCells.routeLayers has no entry for the first routing layer ${routeL}. Add its direction, pitch and width to the package's pdk.json.`);
  const cut = rules.cutSize?.[cutL] ?? rules.minWidth[cutL];
  if (!cut) throw new Error(`The package gives no cut size for ${layerLabel(pdk, cutL)} (${cutL}), the via from the pins to ${routeL}. Add layout.rules.cut.${cutL} to its pdk.json.`);
  const crossLayer = cfg.routeLayers.find((l) => l.layer !== routeL && l.direction !== route.direction);
  const upCut = CUT_LINKS.find(([, ls]) => ls[0] === routeL)?.[0];
  let upPad: AccessContext["upPad"];
  if (upCut) {
    const width = Math.max(route.width, rules.minWidth[routeL] ?? 0);
    let along = width, across = width;
    for (const c of [cutL, upCut]) {
      const size = rules.cutSize?.[c] ?? rules.minWidth[c];
      if (!size) continue;
      const e = enclosureOf(rules, c, routeL);
      along = Math.max(along, size + 2 * e.ends);
      across = Math.max(across, size + 2 * e.value);
    }
    upPad = { along: Math.ceil(along / 2 / g) * g * 2, across: Math.ceil(across / 2 / g) * g * 2 };
  }
  return {
    ...(upPad ? { upPad } : {}),
    rules, g, cfg, pinL, cutL, routeL, route,
    trackOffset: route.offset ?? route.pitch / 2,
    ...(crossLayer ? { cross: { pitch: crossLayer.pitch, offset: crossLayer.offset ?? crossLayer.pitch / 2 } } : {}),
    cut,
    encPin: enclosureOf(rules, cutL, pinL),
    encRoute: enclosureOf(rules, cutL, routeL),
    minArea: rules.minArea[routeL] ?? 0,
    minWidth: rules.minWidth[routeL] ?? 0,
    cutSp: rules.minSpacing[cutL] ?? 0,
    names: { pin: layerLabel(pdk, pinL), cut: layerLabel(pdk, cutL), route: layerLabel(pdk, routeL) },
  };
}

/** Grid values `offset + k * pitch` inside [lo, hi]. */
function gridIn(lo: number, hi: number, pitch: number, offset: number): number[] {
  if (!(pitch > 0)) return [];
  const out: number[] = [];
  for (let k = Math.ceil((lo - offset) / pitch); offset + k * pitch <= hi; k++) out.push(offset + k * pitch);
  return out;
}

/** The oriented cell's obstacles on the cut and first routing layers, plus the supply rails when they are drawn on the routing layer. */
function cellObstacles(cell: StdCellMaster, o: RowOrientation, ctx: AccessContext, signalPin?: string): StdCellShape[] {
  const out: StdCellShape[] = [];
  const keep = (s: StdCellShape) => s.layer === ctx.cutL || s.layer === ctx.routeL;
  for (const s of cell.obs) if (keep(s)) out.push(orientBox(s, o, cell.width, cell.height));
  for (const p of cell.pins) if (p.name !== signalPin) for (const s of p.shapes) if (keep(s)) out.push(orientBox(s, o, cell.width, cell.height));
  const pg = ctx.cfg.powerGrid;
  if (pg.railLayer === ctx.routeL && pg.railWidth > 0) {
    const half = Math.floor(pg.railWidth / 2 / ctx.g) * ctx.g;
    out.push({ layer: ctx.routeL, x1: 0, y1: -half, x2: cell.width, y2: pg.railWidth - half });
    out.push({ layer: ctx.routeL, x1: 0, y1: cell.height - half, x2: cell.width, y2: cell.height - half + pg.railWidth });
  }
  return out;
}

/** Every legal access point of one pin in one orientation, best first. */
function pinCandidates(cell: StdCellMaster, o: RowOrientation, pin: StdCellPin, ctx: AccessContext): PinAccessPoint[] {
  const W = cell.width, H = cell.height, g = ctx.g;
  const rects = pin.shapes.filter((s) => s.layer === ctx.pinL).map((s) => orientBox(s, o, W, H));
  const obstacles = cellObstacles(cell, o, ctx, pin.name);
  const ownRoute = pin.shapes.filter((s) => s.layer === ctx.routeL).map((s) => orientBox(s, o, W, H));
  if (!rects.length && !ownRoute.length) return [];
  const horizontal = ctx.route.direction === "H";
  // Boxes in (along, across) of the track: H tracks run along x, V tracks along y.
  const mk = (aLo: number, aHi: number, cLo: number, cHi: number): Box => (horizontal ? { x1: aLo, x2: aHi, y1: cLo, y2: cHi } : { x1: cLo, x2: cHi, y1: aLo, y2: aHi });
  const half = Math.floor(ctx.cut / 2 / g) * g;
  const centres: { x: number; y: number; onTrack: boolean }[] = [];
  const seen = new Set<string>();
  const add = (x: number, y: number, onTrack: boolean) => {
    const k = `${x},${y}`;
    if (seen.has(k)) return;
    seen.add(k);
    centres.push({ x, y, onTrack });
  };
  for (const r of rects) {
    const [tLo, tHi, aLo, aHi] = horizontal ? [r.y1, r.y2, r.x1, r.x2] : [r.x1, r.x2, r.y1, r.y2];
    const along = ctx.cross ? gridIn(aLo, aHi, ctx.cross.pitch, ctx.cross.offset) : [];
    along.push(snap((aLo + aHi) / 2, g));
    for (const t of gridIn(tLo, tHi, ctx.route.pitch, ctx.trackOffset)) for (const a of along) add(horizontal ? a : t, horizontal ? t : a, true);
  }
  const build = (list: { x: number; y: number; onTrack: boolean }[]): PinAccessPoint[] => {
    const out: PinAccessPoint[] = [];
    for (const c of list) {
      const cut: Box = { x1: c.x - half, y1: c.y - half, x2: c.x - half + ctx.cut, y2: c.y - half + ctx.cut };
      if (cut.x1 < 0 || cut.y1 < 0 || cut.x2 > W || cut.y2 > H) continue;
      const e = ctx.encPin;
      if (!covered(grow(cut, e.ends, e.value), rects) && !covered(grow(cut, e.value, e.ends), rects)) continue;
      if (obstacles.some((ob) => ob.layer === ctx.cutL && !clear(cut, ob, ctx.cutSp))) continue;
      // The landing: ends along the track, the side enclosure across it, at least a wire wide.
      const [caLo, caHi, ccLo, ccHi] = horizontal ? [cut.x1, cut.x2, cut.y1, cut.y2] : [cut.y1, cut.y2, cut.x1, cut.x2];
      let cLo = ccLo - ctx.encRoute.value, cHi = ccHi + ctx.encRoute.value;
      const across = Math.max(cHi - cLo, ctx.minWidth, ctx.route.width);
      if (cHi - cLo < across) {
        const centre = (ccLo + ccHi) / 2;
        cLo = Math.floor((centre - across / 2) / g) * g;
        cHi = cLo + Math.ceil(across / g) * g;
      }
      const aLo = caLo - ctx.encRoute.ends, aHi = caHi + ctx.encRoute.ends;
      const len = aHi - aLo;
      const need = ctx.minArea > 0 ? Math.max(len, Math.ceil(ctx.minArea / (cHi - cLo) / g) * g) : len;
      const extra = need - len;
      const options: { ext: PinAccessPoint["extension"]; lo: number; hi: number }[] =
        extra <= 0
          ? [{ ext: "none", lo: aLo, hi: aHi }]
          : [
              { ext: "plus", lo: aLo, hi: aHi + extra },
              { ext: "minus", lo: aLo - extra, hi: aHi },
              { ext: "center", lo: aLo - Math.floor(extra / 2 / g) * g, hi: aHi + (extra - Math.floor(extra / 2 / g) * g) },
            ];
      // Off every track (the fallback below): the landing runs across, on its own metal, to the
      // nearest track on either side, where the router joins it.
      const at = horizontal ? c.y : c.x;
      const k0 = Math.floor((at - ctx.trackOffset) / ctx.route.pitch);
      const jogs: (number | null)[] = c.onTrack ? [null] : [k0, k0 + 1].map((k) => ctx.trackOffset + k * ctx.route.pitch).sort((p, q) => Math.abs(p - at) - Math.abs(q - at) || p - q);
      for (const jog of jogs) for (const opt of options) {
        let pad = mk(opt.lo, opt.hi, cLo, cHi);
        if (jog !== null) {
          const wLo = Math.floor((jog - across / 2) / g) * g, wHi = wLo + Math.ceil(across / g) * g;
          pad = mk(opt.lo, opt.hi, Math.min(cLo, wLo), Math.max(cHi, wHi));
        }
        // The way up: the via to the layer above lands on a cross track; the landing grows to hold
        // the nearest one's pad, so the checks below (and between pins) see the metal the router draws.
        if (ctx.cross && ctx.upPad) {
          const centre = horizontal ? c.x : c.y, track = jog ?? (horizontal ? c.y : c.x);
          const k = Math.round((centre - ctx.cross.offset) / ctx.cross.pitch);
          const span = horizontal ? W : H, half = ctx.upPad.along / 2;
          const tracks = [k - 2, k - 1, k, k + 1, k + 2].map((i) => ctx.cross!.offset + i * ctx.cross!.pitch).sort((a, b) => Math.abs(a - centre) - Math.abs(b - centre) || a - b);
          const near = tracks.find((t) => t - half >= 0 && t + half <= span) ?? tracks[0];
          const up = mk(near - ctx.upPad.along / 2, near + ctx.upPad.along / 2, track - ctx.upPad.across / 2, track + ctx.upPad.across / 2);
          pad = { x1: Math.min(pad.x1, up.x1), y1: Math.min(pad.y1, up.y1), x2: Math.max(pad.x2, up.x2), y2: Math.max(pad.y2, up.y2) };
        }
        if (pad.x1 < 0 || pad.y1 < 0 || pad.x2 > W || pad.y2 > H) continue;
        let margin = MARGIN_CAP;
        let ok = true;
        for (const ob of obstacles) {
          if (ob.layer === ctx.routeL) {
            if (ownRoute.some((s) => overlapsBox(s, ob))) continue;
            const sp = spacingBetween(ctx.rules, ctx.routeL, pad, ob);
            if (!clear(pad, ob, sp)) {
              ok = false;
              break;
            }
            margin = Math.min(margin, distance(pad, ob) - sp);
          } else if (ob.layer === ctx.cutL) margin = Math.min(margin, distance(cut, ob) - ctx.cutSp);
        }
        if (!ok) continue;
        const edge = Math.min(MARGIN_CAP, pad.x1, W - pad.x2);
        const score = (c.onTrack ? 1000 : 0) + (opt.ext === "none" ? 30 : opt.ext === "center" ? 20 : 10) + Math.max(0, margin) + edge;
        out.push({ pin: pin.name, x: c.x, y: c.y, onTrack: c.onTrack, extension: opt.ext, cut, pad, score });
      }
    }
    return out;
  };
  let out = build(centres);
  if (!out.length) {
    // No track crosses the pin where a via fits: the via off track, at the pin's centre and as far
    // to either side across the tracks as the pin holds it (nearer the track it jogs to, or clear of a
    // neighbour's landing), at each place along the pin a via could go up and at its two ends.
    const fallback: { x: number; y: number; onTrack: boolean }[] = [];
    const edge = half + ctx.encPin.value;
    for (const r of rects) {
      const [tLo, tHi, aLo, aHi] = horizontal ? [r.y1, r.y2, r.x1, r.x2] : [r.x1, r.x2, r.y1, r.y2];
      const across = [snap((tLo + tHi) / 2, g), Math.ceil((tLo + edge) / g) * g, Math.floor((tHi - edge) / g) * g].filter((t) => t >= tLo && t <= tHi);
      const along = ctx.cross ? gridIn(aLo, aHi, ctx.cross.pitch, ctx.cross.offset) : [];
      along.push(snap((aLo + aHi) / 2, g), Math.ceil((aLo + edge) / g) * g, Math.floor((aHi - edge) / g) * g);
      for (const t of across) for (const a of along) {
        const k = `${horizontal ? a : t},${horizontal ? t : a}`;
        if (fallback.some((f) => `${f.x},${f.y}` === k)) continue;
        fallback.push({ x: horizontal ? a : t, y: horizontal ? t : a, onTrack: false });
      }
    }
    out = build(fallback);
  }
  // A pin drawn on the first routing layer: the landing on its own metal, on a track that crosses it, no cut.
  const directs = (list: { r: Box; t: number; onTrack: boolean }[]): PinAccessPoint[] => {
    const res: PinAccessPoint[] = [];
    const across = Math.max(ctx.minWidth, ctx.route.width);
    for (const { r, t, onTrack } of list) {
      const [aLo, aHi] = horizontal ? [r.x1, r.x2] : [r.y1, r.y2];
      const cLo = Math.floor((t - across / 2) / g) * g, cHi = cLo + Math.ceil(across / g) * g;
      const pad = mk(Math.max(0, aLo), Math.min(horizontal ? W : H, aHi), cLo, cHi);
      if (pad.x1 < 0 || pad.y1 < 0 || pad.x2 > W || pad.y2 > H || pad.x2 <= pad.x1 || pad.y2 <= pad.y1) continue;
      let margin = MARGIN_CAP;
      let ok = true;
      for (const ob of obstacles) {
        if (ob.layer !== ctx.routeL || ownRoute.some((s) => overlapsBox(s, ob))) continue;
        const sp = spacingBetween(ctx.rules, ctx.routeL, pad, ob);
        if (!clear(pad, ob, sp)) {
          ok = false;
          break;
        }
        margin = Math.min(margin, distance(pad, ob) - sp);
      }
      if (!ok) continue;
      const edge = Math.min(MARGIN_CAP, pad.x1, W - pad.x2);
      const a = snap((aLo + aHi) / 2, g);
      res.push({ pin: pin.name, x: horizontal ? a : t, y: horizontal ? t : a, onTrack, extension: "none", cut: pad, pad, direct: true, score: (onTrack ? 1000 : 0) + 40 + Math.max(0, margin) + edge });
    }
    return res;
  };
  const onTracks: { r: Box; t: number; onTrack: boolean }[] = [];
  for (const r of ownRoute) for (const t of gridIn(horizontal ? r.y1 : r.x1, horizontal ? r.y2 : r.x2, ctx.route.pitch, ctx.trackOffset)) onTracks.push({ r, t, onTrack: true });
  let direct = directs(onTracks);
  if (!direct.length) direct = directs(ownRoute.map((r) => ({ r, t: snap(horizontal ? (r.y1 + r.y2) / 2 : (r.x1 + r.x2) / 2, g), onTrack: false })));
  out.push(...direct);
  out.sort((a, b) => b.score - a.score || a.x - b.x || a.y - b.y || cmp(a.extension, b.extension));
  // Off-track points tie on score far more often (no track to prefer), so a pin reached only off
  // track keeps more of them for the search over the cell's pins.
  return out.slice(0, out.some((c) => c.onTrack) ? MAX_CANDIDATES : MAX_OFFTRACK_CANDIDATES);
}

/** Two access points of different pins are mutually legal: their cuts and their landings keep the spacing. */
function compatible(a: PinAccessPoint, b: PinAccessPoint, ctx: Pick<AccessContext, "rules" | "routeL" | "cutSp">): boolean {
  return (a.direct || b.direct || clear(a.cut, b.cut, ctx.cutSp)) && clear(a.pad, b.pad, spacingBetween(ctx.rules, ctx.routeL, a.pad, b.pad));
}

function patternOf(points: PinAccessPoint[], width: number): Omit<PinAccessPattern, "index"> {
  let left = width, right = width, score = 0;
  for (const p of points) {
    score += p.score;
    left = Math.min(left, p.pad.x1, p.cut.x1);
    right = Math.min(right, width - p.pad.x2, width - p.cut.x2);
  }
  return { points, score, left, right };
}

function lexGreater(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** Up to MAX_PATTERNS mutually-legal patterns, or why there is none. */
function cellPatterns(cell: StdCellMaster, o: RowOrientation, ctx: AccessContext): { patterns: PinAccessPattern[] } | { pin?: string; reason: string } {
  const pins = cell.pins.filter((p) => p.signal);
  const cands: PinAccessPoint[][] = [];
  for (const p of pins) {
    const c = pinCandidates(cell, o, p, ctx);
    if (!c.length) {
      const onLayer = p.shapes.some((s) => s.layer === ctx.pinL);
      const why = onLayer
        ? `no ${ctx.names.cut} cut with its ${ctx.names.pin} enclosure fits inside the pin's ${ctx.names.pin} shapes with a ${ctx.names.route} landing${ctx.minArea ? ` of ${ctx.minArea} nm²` : ""} inside the cell and clear of its obstructions`
        : `the pin has no shape on ${ctx.names.pin} (the pin-access layer) or ${ctx.names.route} (the first routing layer)`;
      return {
        pin: p.name,
        reason: `${cell.name} (${o}): pin ${p.name} cannot be reached: ${why}. Leave ${cell.name} out of layout.stdCells.qualifiedCells and the synthesis library, or ask the foundry for its access template.`,
      };
    }
    cands.push(c);
  }
  const solutions: PinAccessPoint[][] = [];
  const chosen: PinAccessPoint[] = [];
  let nodes = 0;
  let worst: { depth: number; a: string; b: string } | null = null;
  const dfs = (i: number) => {
    if (solutions.length >= MAX_SOLUTIONS || nodes > NODE_BUDGET) return;
    if (i === pins.length) {
      solutions.push([...chosen]);
      return;
    }
    let any = false;
    for (const c of cands[i]) {
      nodes++;
      const clash = chosen.find((d) => !compatible(c, d, ctx));
      if (clash) {
        if (!worst || i > worst.depth) worst = { depth: i, a: clash.pin, b: c.pin };
        continue;
      }
      any = true;
      chosen.push(c);
      dfs(i + 1);
      chosen.pop();
      if (solutions.length >= MAX_SOLUTIONS || nodes > NODE_BUDGET) return;
    }
    if (!any && !worst) worst = { depth: i, a: pins[i].name, b: pins[i].name };
  };
  dfs(0);
  if (!solutions.length) {
    const w = worst as { a: string; b: string } | null;
    return {
      ...(w ? { pin: w.b } : {}),
      reason: `${cell.name} (${o}): every access point of pin ${w?.b ?? "?"} crowds the one of pin ${w?.a ?? "?"} (${ctx.names.cut} cuts ${ctx.cutSp} nm apart and ${ctx.names.route} landings at their spacing). Leave ${cell.name} out of layout.stdCells.qualifiedCells and the synthesis library, or ask the foundry for its access template.`,
    };
  }
  const all = solutions.map((s) => patternOf(s, cell.width));
  const picked: Omit<PinAccessPattern, "index">[] = [];
  const rest = all.map((_, i) => i);
  // The best first; then the one most unlike those kept (other room at the cell's edges, other points), then by score.
  rest.sort((a, b) => all[b].score - all[a].score || a - b);
  picked.push(all[rest.shift()!]);
  while (picked.length < MAX_PATTERNS && rest.length) {
    let best = -1, bestKey: number[] = [];
    for (const i of rest) {
      const p = all[i];
      const distinctEdges = picked.every((q) => q.left !== p.left || q.right !== p.right) ? 1 : 0;
      const differ = Math.min(...picked.map((q) => p.points.filter((pt, k) => pt.x !== q.points[k].x || pt.y !== q.points[k].y || pt.extension !== q.points[k].extension).length));
      if (differ === 0) continue;
      const key = [distinctEdges, Math.max(p.left, p.right), differ, p.score];
      if (best < 0 || lexGreater(key, bestKey)) {
        best = i;
        bestKey = key;
      }
    }
    if (best < 0) break;
    picked.push(all[best]);
    rest.splice(rest.indexOf(best), 1);
  }
  return { patterns: picked.map((p, index) => ({ index, ...p })) };
}

/**
 * The pin-access table of a library: for every cell with signal pins and every orientation it
 * may be placed in, up to three patterns, each one access point per signal pin (a cut on the
 * access via layer inside the pin with its enclosure, on a track of the first routing layer where
 * one crosses the pin, and a landing lengthened along its track to the layer's minimum area),
 * all clear of each other and of the cell's obstructions. A cell with no pattern in an
 * orientation is dropped with why. `hash` is the `pinAccessTableHash`.
 */
export function generatePinAccessTable(lib: StdCellLibrary, pdk: Pdk): PinAccessTable {
  const ctx = accessContext(lib, pdk);
  const entries: PinAccessEntry[] = [];
  const droppedCells: PinAccessDrop[] = [];
  const noAccessCells: string[] = [];
  for (const cell of lib.cells) {
    if (!cell.pins.some((p) => p.signal)) {
      noAccessCells.push(cell.name);
      continue;
    }
    const mine: PinAccessEntry[] = [];
    const drops: PinAccessDrop[] = [];
    for (const o of allowedOrientations(cell)) {
      const r = cellPatterns(cell, o, ctx);
      if ("patterns" in r) mine.push({ cell: cell.name, orientation: o, width: cell.width, height: cell.height, patterns: r.patterns, obstacles: cellObstacles(cell, o, ctx) });
      else drops.push({ cell: cell.name, orientation: o, ...(r.pin ? { pin: r.pin } : {}), reason: r.reason });
    }
    if (drops.length) droppedCells.push(...drops);
    else entries.push(...mine);
  }
  const body: Omit<PinAccessTable, "hash"> = {
    schema: 1,
    libraryName: lib.libraryName,
    cellLibraryHash: lib.cellLibraryHash,
    pinAccessLayer: ctx.pinL,
    accessViaLayer: ctx.cutL,
    firstRouteLayer: ctx.routeL,
    track: { direction: ctx.route.direction, pitch: ctx.route.pitch, offset: ctx.trackOffset },
    siteWidth: lib.site.width,
    entries,
    noAccessCells,
    droppedCells,
  };
  return { ...body, hash: pinAccessTableHash(body) };
}

/** The table's hash: SHA-256 of its canonical JSON without `hash`. */
export function pinAccessTableHash(table: Omit<PinAccessTable, "hash"> | PinAccessTable): string {
  const { hash: _drop, ...body } = table as PinAccessTable;
  return sha256HexText(canonicalJson(body));
}

// ---------- row-level selection ----------

export interface RowPlacement {
  instName: string;
  cell: string;
  /** Left edge of the placed (oriented) cell, nm. */
  x: number;
  orientation: RowOrientation;
}

export interface RowPinChoice {
  instName: string;
  cell: string;
  orientation: RowOrientation;
  /** The pattern's index in the table; -1 for a cell with no signal pins. */
  pattern: number;
  /** The access points moved to the row (x offset by the placement). */
  points: PinAccessPoint[];
}

export interface RowConflict {
  leftInst: string;
  rightInst: string;
  reason: string;
  fix: string;
  /** Every pattern of the cell (`rightInst`, also `leftInst`) comes too near the row's fixed shapes: move or flip it. */
  fixed?: true;
}

/** Metal or cut fixed in a row (the power grid's via stacks and straps), in the row's coordinates (x as placed, y from the row's bottom). */
export interface RowFixedShape extends Box {
  layer: LayerName;
}

/** The first of the row's fixed shapes a pattern placed at `x` comes too near, or null. */
function fixedClash(pattern: PinAccessPattern, x: number, fixed: RowFixedShape[], table: PinAccessTable, rules: DrcRules): string | null {
  const cutL = table.accessViaLayer, routeL = table.firstRouteLayer;
  const cutSp = rules.minSpacing[cutL] ?? 0;
  for (const p of pattern.points) {
    const pad = shift(p.pad, x);
    const cut = p.direct ? null : shift(p.cut, x);
    for (const f of fixed) {
      if (cut && f.layer === cutL && !clear(cut, f, cutSp)) return `the ${cutL} cut of pin ${p.pin} closer than ${cutSp} nm to the power grid's ${cutL} at (${f.x1}, ${f.y1})`;
      if (f.layer === routeL) {
        const sp = spacingBetween(rules, routeL, pad, f);
        if (!clear(pad, f, sp)) return `the ${routeL} landing of pin ${p.pin} closer than ${sp} nm to the power grid's ${routeL} at (${f.x1}, ${f.y1})`;
      }
    }
  }
  return null;
}

export type RowSelection = { ok: true; choices: RowPinChoice[]; score: number } | { ok: false; conflict: RowConflict };

/** Why two placed patterns (with the cells' obstacles) cannot stand side by side, or null when they can. */
function rowClash(
  a: { pattern: PinAccessPattern | null; entry: PinAccessEntry | null; x: number },
  b: { pattern: PinAccessPattern | null; entry: PinAccessEntry | null; x: number },
  table: PinAccessTable,
  rules: DrcRules,
): string | null {
  const cutL = table.accessViaLayer, routeL = table.firstRouteLayer;
  const cutSp = rules.minSpacing[cutL] ?? 0;
  const side = (s: typeof a) => ({
    cuts: (s.pattern?.points ?? []).filter((p) => !p.direct).map((p) => ({ pin: p.pin, box: shift(p.cut, s.x) })),
    pads: (s.pattern?.points ?? []).map((p) => ({ pin: p.pin, box: shift(p.pad, s.x) })),
    obs: (s.entry?.obstacles ?? []).map((o) => ({ layer: o.layer, box: shift(o, s.x) })),
  });
  const A = side(a), B = side(b);
  const one = (P: typeof A, Q: typeof A): string | null => {
    for (const c of P.cuts) {
      for (const d of Q.cuts) if (!clear(c.box, d.box, cutSp)) return `${table.accessViaLayer} cuts of pins ${c.pin} and ${d.pin} closer than ${cutSp} nm`;
      for (const o of Q.obs) if (o.layer === cutL && !clear(c.box, o.box, cutSp)) return `the ${cutL} cut of pin ${c.pin} closer than ${cutSp} nm to the neighbour's ${cutL}`;
    }
    for (const p of P.pads) {
      for (const q of Q.pads) {
        const sp = spacingBetween(rules, routeL, p.box, q.box);
        if (!clear(p.box, q.box, sp)) return `${routeL} landings of pins ${p.pin} and ${q.pin} closer than ${sp} nm`;
      }
      for (const o of Q.obs) {
        if (o.layer !== routeL) continue;
        const sp = spacingBetween(rules, routeL, p.box, o.box);
        if (!clear(p.box, o.box, sp)) return `the ${routeL} landing of pin ${p.pin} closer than ${sp} nm to the neighbour's ${routeL}`;
      }
    }
    return null;
  };
  return one(A, B) ?? one(B, A);
}

/**
 * One pin-access pattern per placed cell of a row, so that no two abutting cells' landings or
 * cuts break the spacing: exact dynamic programming left to right over the patterns, maximising
 * the summed pattern scores (track alignment and margin); ties keep the lower pattern index.
 * Cells without signal pins (fill, taps, end caps) are transparent. When no choice works, the
 * first pair of cells that cannot stand side by side is reported with what to do.
 */
export function selectRowPinPatterns(row: RowPlacement[], table: PinAccessTable, rules: DrcRules, fixed: RowFixedShape[] = []): RowSelection {
  const byKey: Record<string, PinAccessEntry> = {};
  for (const e of table.entries) byKey[`${e.cell}\u0000${e.orientation}`] = e;
  const noAccess = new Set(table.noAccessCells);
  const dropped: Record<string, string> = {};
  for (const d of table.droppedCells) if (dropped[d.cell] === undefined) dropped[d.cell] = d.reason;
  const items = row.map((r) => ({ r, entry: byKey[`${r.cell}\u0000${r.orientation}`] ?? null }));
  for (const it of items) {
    if (it.entry || noAccess.has(it.r.cell)) continue;
    const why = dropped[it.r.cell] ?? `${it.r.cell} has no pin-access entry in orientation ${it.r.orientation}`;
    return {
      ok: false,
      conflict: { leftInst: it.r.instName, rightInst: it.r.instName, reason: why, fix: `Replace ${it.r.instName} with a qualified cell, or place ${it.r.cell} in an orientation its LEF SYMMETRY allows.` },
    };
  }
  // How far from a cell a fixed shape can still be too near one of its landings (a landing may run up to 1 µm past the cell).
  const fixedReach = fixed.length ? Math.max(0, ...Object.values(rules.minSpacing).map((v) => v ?? 0), ...(rules.wideSpacing ?? []).map((r) => r.value)) + 1000 : 0;
  // dp over the pattern-bearing cells; state = pattern of the last one.
  type State = { score: number; from: number };
  const bearing = items.map((it, i) => ({ ...it, i })).filter((it) => it.entry);
  const table2: State[][] = [];
  let prev: (typeof bearing)[number] | null = null;
  for (let k = 0; k < bearing.length; k++) {
    const cur = bearing[k];
    const states: State[] = [];
    // The patterns the row's fixed shapes leave (only those near the cell are looked at).
    const near = fixed.filter((f) => f.x2 > cur.r.x - fixedReach && f.x1 < cur.r.x + cur.entry!.width + fixedReach);
    const fixedWhy = cur.entry!.patterns.map((pat) => (near.length ? fixedClash(pat, cur.r.x, near, table, rules) : null));
    if (fixedWhy.length && fixedWhy.every((w) => w)) {
      return {
        ok: false,
        conflict: {
          leftInst: cur.r.instName,
          rightInst: cur.r.instName,
          fixed: true,
          reason: `Every pin-access pattern of ${cur.r.instName} (${cur.r.cell}, ${cur.r.orientation}) comes too near the power grid: ${fixedWhy[0]}.`,
          fix: `Move ${cur.r.instName} by a site or flip it, or move the power straps (layout.stdCells.powerGrid).`,
        },
      };
    }
    for (let p = 0; p < cur.entry!.patterns.length; p++) {
      const pat = cur.entry!.patterns[p];
      if (fixedWhy[p]) {
        states.push({ score: -Infinity, from: -1 });
        continue;
      }
      if (!prev) {
        states.push({ score: pat.score, from: -1 });
        continue;
      }
      let best: State = { score: -Infinity, from: -1 };
      table2[k - 1].forEach((st, q) => {
        if (st.score === -Infinity) return;
        const clash = rowClash({ pattern: prev!.entry!.patterns[q], entry: prev!.entry, x: prev!.r.x }, { pattern: pat, entry: cur.entry, x: cur.r.x }, table, rules);
        if (clash) return;
        const s = st.score + pat.score;
        if (s > best.score) best = { score: s, from: q };
      });
      states.push(best);
    }
    if (prev && states.every((s) => s.score === -Infinity)) {
      const reachable = table2[k - 1].findIndex((s) => s.score !== -Infinity);
      const why = rowClash({ pattern: prev.entry!.patterns[reachable], entry: prev.entry, x: prev.r.x }, { pattern: cur.entry!.patterns[Math.max(0, fixedWhy.findIndex((w) => !w))], entry: cur.entry, x: cur.r.x }, table, rules);
      return {
        ok: false,
        conflict: {
          leftInst: prev.r.instName,
          rightInst: cur.r.instName,
          reason: `Every pin-access pattern of ${prev.r.instName} (${prev.r.cell}, ${prev.r.orientation}) clashes with every one of ${cur.r.instName} (${cur.r.cell}, ${cur.r.orientation}) at their boundary: ${why ?? "spacing"}.`,
          fix: `Put a one-site (${table.siteWidth} nm) filler between ${prev.r.instName} and ${cur.r.instName}, or flip one of them.`,
        },
      };
    }
    table2.push(states);
    prev = cur;
  }
  const pick: number[] = new Array(bearing.length).fill(-1);
  let total = 0;
  if (bearing.length) {
    const last = table2[bearing.length - 1];
    let at = 0;
    for (let p = 1; p < last.length; p++) if (last[p].score > last[at].score) at = p;
    total = last[at].score;
    for (let k = bearing.length - 1; k >= 0; k--) {
      pick[k] = at;
      at = table2[k][at].from;
    }
  }
  const chosen: Record<number, number> = {};
  bearing.forEach((b, k) => (chosen[b.i] = pick[k]));
  const choices: RowPinChoice[] = items.map((it, i) => {
    const p = it.entry ? it.entry.patterns[chosen[i]] : null;
    return {
      instName: it.r.instName,
      cell: it.r.cell,
      orientation: it.r.orientation,
      pattern: p ? p.index : -1,
      points: (p?.points ?? []).map((pt) => ({ ...pt, x: pt.x + it.r.x, cut: shift(pt.cut, it.r.x), pad: shift(pt.pad, it.r.x) })),
    };
  });
  return { ok: true, choices, score: total };
}

// ---------- Phase 0 row-context qualification layout ----------

export interface RowQualificationOptions {
  /** Cells to qualify (default: every cell with signal pins, less the table's dropped ones). */
  cells?: string[];
  /** The abutting neighbour on both sides (default: the narrowest candidate). */
  neighbor?: string;
  /** With a table, every row's access patterns are chosen (`selectRowPinPatterns`) and drawn: cuts and landings. */
  table?: PinAccessTable;
  /** Longest row, nm (default 120 sites). */
  maxRowWidthNm?: number;
  /** Name of the top cell (default `<library>_rowqual`). */
  name?: string;
}

export interface RowQualificationPlacement extends RowPlacement {
  row: number;
  role: StdCellRole;
  /** The cell under test (else a neighbour, tap, end cap or filler). */
  dut: boolean;
}

export interface RowQualification {
  layout: LayoutCell;
  placements: RowQualificationPlacement[];
  rows: number;
  /** Rows whose patterns could not be chosen (then no access shapes are drawn in that row). */
  conflicts: (RowConflict & { row: number })[];
  notes: string[];
}

/**
 * The library cell that stands for a standard cell in a layout: named after its GDS structure
 * (the foundry's own geometry is written at export), with the LEF's pins as conductors and a
 * keep-out on each signal pin and obstruction, marked for hierarchical transistor-level LVS
 * (unless the package lists it in `flatLvsCells`).
 */
export function stdCellLayoutCell(cell: StdCellMaster, lib: StdCellLibrary, pdk: Pick<Pdk, "id">, rules: DrcRules): LayoutCell {
  const shapes: LayoutRect[] = [];
  const pins: LayoutPin[] = [];
  let n = 0;
  for (const p of cell.pins) {
    // A pin drawn on a well (the bulk pins on N-well / P-well) is no conductor to route to: the
    // foundry's structure carries the wells, and a LEF's well slivers are no shapes to check.
    for (const s of p.shapes.filter((x) => METAL_STACK.includes(x.layer))) {
      shapes.push({ id: `p${n++}`, layer: s.layer, ...plain(s), net: p.name, role: "pin" });
      pins.push({ name: p.name, net: p.name, layer: s.layer, ...plain(s) });
      if (p.signal) shapes.push({ id: `k${n++}`, layer: s.layer, ...plain(s), role: "keepout" });
    }
  }
  for (const s of cell.obs) shapes.push({ id: `k${n++}`, layer: s.layer, ...plain(s), role: "keepout" });
  const bbox = { x1: 0, y1: 0, x2: cell.width, y2: cell.height };
  // A cell the package has LVS compare flat (`flatLvsCells`) is opened into its parent.
  const flat = !!lib.config.flatLvsCells?.includes(cell.name);
  shapes.push({ id: `b${n++}`, layer: "BOUNDARY", ...bbox, role: "cell" });
  return {
    name: cell.name,
    pdk: pdk.id,
    lambda: rules.lambda,
    shapes,
    labels: [],
    pins,
    devices: [],
    terminals: [],
    ports: [...new Set(cell.pins.map((p) => p.name))],
    bbox,
    rules,
    notes: [],
    foundry: { cell: cell.name, file: lib.config.gds, structure: cell.name, label: `${lib.libraryName} ${cell.name}, foundry standard cell`, hierarchicalLvs: !flat },
    hierarchicalLvs: !flat,
  };
}

/** The placement of a W x H cell in orientation `o` with its oriented lower-left at (x, y), as a sub-cell reference. */
export function orientedRef(o: RowOrientation, x: number, y: number, w: number, h: number): Pick<LayoutRef, "x" | "y" | "rot" | "mirror"> {
  if (o === "N") return { x, y, rot: 0 };
  if (o === "FS") return { x, y: y + h, rot: 0, mirror: true };
  if (o === "S") return { x: x + w, y: y + h, rot: 180 };
  return { x: x + w, y, rot: 180, mirror: true };
}

/**
 * Phase 0: a row-context layout for qualifying a library with the foundry decks. Every candidate
 * cell in every orientation the placer may use (N and FN in upright rows, FS and S in flipped
 * ones), each between two abutting neighbours, with the package's tap policy (`periodic`: tap
 * cells at most `tapPitchNm` apart; `endcap_and_filltie`: end caps at both row ends and a tie
 * filler between groups; `self_tapped`: none), rows filled to one width with fillers, and the
 * supply rails on `powerGrid.railLayer`. The cells are foundry cells marked for hierarchical LVS,
 * so the layout goes straight into the built-in DRC and `buildSignoffJob`.
 */
export function buildRowQualificationLayout(lib: StdCellLibrary, pdk: Pdk, opts: RowQualificationOptions = {}): RowQualification {
  const cfg = lib.config;
  const rules = deriveRules(pdk);
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const H = lib.site.height;
  const byName: Record<string, StdCellMaster> = {};
  for (const c of lib.cells) byName[c.name] = c;
  const need = (name: string | undefined, what: string): StdCellMaster => {
    const c = name ? byName[name] : undefined;
    if (!c) throw new Error(`The ${cfg.tapPolicy} tap policy needs ${what}${name ? ` (${name})` : ""}, which the library's LEF does not define. Name a cell of the LEF in layout.stdCells, or change tapPolicy.`);
    return c;
  };
  // `endcap_and_filltie` with a `tapCell` (the tie filler) places it at most `tapPitchNm` apart between the end caps.
  const pitchedTies = cfg.tapPolicy === "endcap_and_filltie" && !!cfg.tapCell;
  const tap = cfg.tapPolicy === "periodic" || pitchedTies ? need(cfg.tapCell, cfg.tapPolicy === "periodic" ? "a tap cell" : "a tie filler (tapCell)") : undefined;
  const tapPitch = tap ? cfg.tapPitchNm ?? 0 : 0;
  if (tap && !(tapPitch > tap.width)) throw new Error(`The ${cfg.tapPolicy} tap policy needs layout.stdCells.tapPitchNm (wider than the tap cell, ${tap.width} nm).`);
  const endL = cfg.tapPolicy === "endcap_and_filltie" ? need(cfg.endcapLeft, "a left end cap") : undefined;
  const endR = cfg.tapPolicy === "endcap_and_filltie" ? need(cfg.endcapRight ?? cfg.endcapLeft, "a right end cap") : undefined;
  const fills = cfg.fillCells.map((f) => byName[f]).filter((c): c is StdCellMaster => !!c).sort((a, b) => b.width - a.width || cmp(a.name, b.name));
  // Without a named tie filler, the narrowest filler goes between groups.
  const filltie = cfg.tapPolicy === "endcap_and_filltie" && !pitchedTies ? (fills.length ? fills[fills.length - 1] : need(undefined, "a fill cell (layout.stdCells.fillCells)")) : undefined;
  const notes: string[] = [];
  const dropped = new Set((opts.table?.droppedCells ?? []).map((d) => d.cell));
  // Cells with signal pins, and the decaps and fillers the flow inserts (each also as a cell under test).
  const candidates = (opts.cells ?? lib.cells.filter((c) => c.pins.some((p) => p.signal) || c.role === "decap" || c.role === "fill").map((c) => c.name))
    .filter((n) => {
      if (!byName[n]) {
        notes.push(`${n} is not in the library's LEF; left out.`);
        return false;
      }
      if (dropped.has(n)) {
        notes.push(`${n} was dropped from the pin-access table; left out of the qualification layout.`);
        return false;
      }
      return true;
    })
    .sort(cmp);
  if (!candidates.length) throw new Error("No cell to qualify. Give the library a LEF with signal-pin cells, or name them in the options.");
  const neighbor = byName[opts.neighbor ?? ""] ?? [...candidates].map((n) => byName[n]).sort((a, b) => a.width - b.width || cmp(a.name, b.name))[0];
  const maxW = opts.maxRowWidthNm ?? 120 * lib.site.width;

  type Item = { cell: StdCellMaster; o: RowOrientation; dut: boolean };
  // Segments: neighbour, cell under test, neighbour; upright family N/FN, flipped FS/S.
  const segs: { up: Item[][]; down: Item[][] } = { up: [], down: [] };
  for (const n of candidates) {
    const c = byName[n];
    for (const o of allowedOrientations(c)) {
      const flipped = o === "FS" || o === "S";
      const no: RowOrientation = flipped ? "FS" : "N";
      (flipped ? segs.down : segs.up).push([{ cell: neighbor, o: no, dut: false }, { cell: c, o, dut: true }, { cell: neighbor, o: no, dut: false }]);
    }
  }
  // The supply straps (below) stand one near each end of the rows. When their via stacks from the
  // rails pass through the first routing layer, they leave pads there that a cell's pin landing
  // must keep clear of: fillers go under them.
  const pg0 = cfg.powerGrid;
  const strapAt = (l: LayerName | undefined) => (l ? METAL_STACK.indexOf(l) : -1);
  const stackCrossesRoute =
    !!pg0.strapLayers[0] && pg0.strapWidth > 0 && strapAt(pg0.railLayer) < strapAt(cfg.firstRouteLayer) && strapAt(cfg.firstRouteLayer) < strapAt(pg0.strapLayers[0]);
  const strapW = Math.ceil(pg0.strapWidth / g) * g;
  const edgeKeep = stackCrossesRoute && fills.length ? Math.ceil((strapW + Math.ceil(strapW / 2) + spacingBetween(rules, cfg.firstRouteLayer, { x1: 0, y1: 0, x2: strapW, y2: pg0.railWidth }, { x1: 0, y1: 0, x2: 0, y2: 0 })) / lib.site.width) * lib.site.width : 0;
  const startW = (tap?.width ?? 0) + (endL?.width ?? 0) + edgeKeep;
  const endW = (tap?.width ?? 0) + (endR?.width ?? 0) + edgeKeep;
  const pack = (list: Item[][]): Item[][][] => {
    const rows: Item[][][] = [];
    let cur: Item[][] = [], w = startW + endW;
    for (const s of list) {
      const sw = s.reduce((a, it) => a + it.cell.width, 0) + (filltie && cur.length ? filltie.width : 0) + (tap ? tap.width : 0);
      if (cur.length && w + sw > maxW) {
        rows.push(cur);
        cur = [];
        w = startW + endW;
      }
      cur.push(s);
      w += sw;
    }
    if (cur.length || !rows.length) rows.push(cur);
    return rows;
  };
  const up = pack(segs.up), down = pack(segs.down);
  const nRows = 2 * Math.max(up.length, down.length);
  // Lay out each row as a sequence; taps go in whenever the next cell would end beyond the pitch.
  const layRow = (segments: Item[][], flipped: boolean, target: number | null): Item[] => {
    const base: RowOrientation = flipped ? "FS" : "N";
    const out: Item[] = [];
    let x = 0, lastTap = 0;
    const put = (it: Item) => {
      if (tap && it.cell !== tap && x + it.cell.width - lastTap > tapPitch) putTap();
      out.push(it);
      x += it.cell.width;
    };
    const putTap = () => {
      out.push({ cell: tap!, o: base, dut: false });
      lastTap = x;
      x += tap!.width;
    };
    // Fillers over `w` nm (a whole number of sites), widest first.
    const fillOver = (w: number) => {
      for (let room = w; ; ) {
        const f = fills.find((c) => c.width <= room);
        if (!f) break;
        put({ cell: f, o: base, dut: false });
        room -= f.width;
      }
    };
    // The end cap is the row's first cell, the first tap right after it.
    if (endL) {
      out.push({ cell: endL, o: base, dut: false });
      x += endL.width;
      lastTap = x;
    }
    if (tap) putTap();
    fillOver(edgeKeep);
    segments.forEach((s, k) => {
      if (filltie && k > 0) put({ cell: filltie, o: base, dut: false });
      // Keep a segment together: a tap goes before it, not between the cell under test and its neighbours.
      const sw = s.reduce((a, it) => a + it.cell.width, 0);
      if (tap && x + sw - lastTap > tapPitch) putTap();
      for (const it of s) {
        out.push(it);
        x += it.cell.width;
      }
    });
    const tail = (endR?.width ?? 0) + (tap?.width ?? 0);
    if (target === null) fillOver(edgeKeep);
    if (target !== null && fills.length) {
      while (true) {
        const room = target - tail - x;
        const f = fills.find((c) => c.width <= room);
        if (!f) break;
        put({ cell: f, o: base, dut: false });
      }
    }
    if (tap) putTap();
    if (endR) out.push({ cell: endR, o: base, dut: false });
    return out;
  };
  const width = (items: Item[]) => items.reduce((a, it) => a + it.cell.width, 0);
  let target = 0;
  for (let r = 0; r < nRows; r++) {
    const flipped = r % 2 === 1;
    target = Math.max(target, width(layRow((flipped ? down : up)[(r - (flipped ? 1 : 0)) / 2] ?? [], flipped, null)));
  }
  const rowsItems: Item[][] = [];
  for (let r = 0; r < nRows; r++) {
    const flipped = r % 2 === 1;
    rowsItems.push(layRow((flipped ? down : up)[(r - (flipped ? 1 : 0)) / 2] ?? [], flipped, target));
  }

  // Nets: supplies and bulks to the one supply and ground, signal pins to a net per instance pin.
  const pg = cfg.powerGrid;
  const netOf = (inst: string, p: StdCellPin) =>
    p.use === "POWER" || p.name === pg.bulkVddName || p.name === pg.vddName ? pg.vddName : p.use === "GROUND" || p.name === pg.bulkVssName || p.name === pg.vssName ? pg.vssName : `${inst}_${p.name}`;
  // Which supply the bottom of an upright row carries: the side the cells' ground pin is on.
  const probe = lib.cells.find((c) => c.pins.some((p) => p.use === "GROUND" && p.shapes.length));
  const gnd = probe?.pins.find((p) => p.use === "GROUND" && p.shapes.length)?.shapes[0];
  const vssAtBottom = gnd ? gnd.y1 + gnd.y2 < H : true;
  const railNet = (k: number) => ((k % 2 === 0) === vssAtBottom ? pg.vssName : pg.vddName);

  const refs: LayoutRef[] = [];
  const library: Record<string, LayoutCell> = {};
  const placements: RowQualificationPlacement[] = [];
  const shapes: LayoutRect[] = [];
  const conflicts: (RowConflict & { row: number })[] = [];
  let sid = 0;
  rowsItems.forEach((items, r) => {
    let x = 0;
    const y = r * H;
    const row: RowPlacement[] = [];
    items.forEach((it, i) => {
      const inst = `R${r}_${i}`;
      if (!library[it.cell.name]) library[it.cell.name] = stdCellLayoutCell(it.cell, lib, pdk, rules);
      const nets: Record<string, string> = {};
      for (const p of it.cell.pins) nets[p.name] = netOf(inst, p);
      refs.push({ id: inst, cell: it.cell.name, ...orientedRef(it.o, x, y, it.cell.width, H), nets });
      placements.push({ instName: inst, cell: it.cell.name, x, orientation: it.o, row: r, role: it.cell.role, dut: it.dut });
      row.push({ instName: inst, cell: it.cell.name, x, orientation: it.o });
      x += it.cell.width;
    });
    if (!opts.table) return;
    const sel = selectRowPinPatterns(row, opts.table, rules);
    if (!sel.ok) {
      conflicts.push({ ...sel.conflict, row: r });
      notes.push(`Row ${r}: ${sel.conflict.reason} ${sel.conflict.fix}`);
      return;
    }
    for (const ch of sel.choices) {
      for (const pt of ch.points) {
        const net = `${ch.instName}_${pt.pin}`;
        if (!pt.direct) shapes.push({ id: `a${sid++}`, layer: opts.table.accessViaLayer, x1: pt.cut.x1, x2: pt.cut.x2, y1: pt.cut.y1 + y, y2: pt.cut.y2 + y, net, role: "via" });
        shapes.push({ id: `a${sid++}`, layer: opts.table.firstRouteLayer, x1: pt.pad.x1, x2: pt.pad.x2, y1: pt.pad.y1 + y, y2: pt.pad.y2 + y, net, role: "route" });
      }
    }
  });
  // Supply rails on every row boundary, as wide as the widest row.
  const half = Math.floor(pg.railWidth / 2 / g) * g;
  const pins: LayoutPin[] = [];
  for (let k = 0; k <= nRows; k++) {
    const net = railNet(k);
    const b = { x1: 0, y1: k * H - half, x2: target, y2: k * H - half + pg.railWidth };
    shapes.push({ id: `rail${k}`, layer: pg.railLayer, ...b, net, role: "rail" });
    if (k < 2) pins.push({ name: net, net, layer: pg.railLayer, ...b });
  }
  // The rails of each net joined by a strap on the package's strap layer, one near each end of the
  // rows, with a via stack on every rail of its net: one supply and one ground, as LVS compares them.
  const strapL = pg.strapLayers[0];
  if (strapL && strapL !== pg.railLayer && pg.strapWidth > 0) {
    const sw = Math.ceil(pg.strapWidth / g) * g;
    const at = [snap(sw, g), snap(target - sw, g)];
    [pg.vddName, pg.vssName].forEach((net, i) => {
      const cx = at[i];
      const rails = Array.from({ length: nRows + 1 }, (_, k) => k).filter((k) => railNet(k) === net);
      if (rails.length < 2) return;
      const yc = (k: number) => k * H - half + Math.floor(pg.railWidth / 2 / g) * g;
      const x1 = cx - Math.floor(sw / 2 / g) * g;
      shapes.push({ id: `strap${i}`, layer: strapL, x1, y1: yc(rails[0]) - Math.floor(pg.railWidth / 2 / g) * g, x2: x1 + sw, y2: yc(rails[rails.length - 1]) + Math.ceil(pg.railWidth / 2 / g) * g, net, role: "strap" });
      for (const k of rails) pushViaStack(shapes, cx, yc(k), pg.railLayer, strapL, net, rules, g, { width: sw, height: pg.railWidth });
    });
  }
  const name = opts.name ?? `${lib.libraryName}_rowqual`;
  const layout: LayoutCell = {
    name,
    pdk: pdk.id,
    lambda: rules.lambda,
    shapes,
    labels: [],
    pins,
    devices: [],
    terminals: [],
    ports: [...new Set(pins.map((p) => p.net))],
    bbox: { x1: 0, y1: 0, x2: target, y2: nRows * H },
    rules,
    notes,
    refs,
    library,
  };
  return { layout, placements, rows: nRows, conflicts, notes };
}

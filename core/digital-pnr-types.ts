// Place and route (digital-pnr.ts): the design model every step shares, the seeded generator, and
// the internal helpers of the steps (masters, pin points, nets, pin access, ECO placement).
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: integer nm, every sort broken by name.

import type { Pdk, PdkStdCellConfig, PdkStdCellRouteLayer } from "./pdk.ts";
import { deriveRules, METAL_STACK, type Box, type DrcRules, type LayerName } from "./layout-types.ts";
import {
  allowedOrientations,
  orientBox,
  selectRowPinPatterns,
  type PinAccessTable,
  type RowOrientation,
  type RowFixedShape,
  type RowPinChoice,
  type StdCellLibrary,
  type StdCellMaster,
  type StdCellRole,
} from "./digital-stdcell.ts";
import type { StaNetlist } from "./digital-sta.ts";
import { cmp, enclosure, metalIndex } from "./digital-util.ts";

// =====================================================================================
// Basics
// =====================================================================================

/** A seeded 32-bit generator (mulberry32): the same sequence on every computer. */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Cells that carry no logic: taps, end caps, fillers, decaps (and the spacers pin access asks for). */
export const PHYSICAL_ROLES: StdCellRole[] = ["tap", "endcap", "fill", "decap"];
/** Cells whose output equals their input (or that only load a net): collapsed by the equivalence proof. */
export const TRANSPARENT_ROLES: StdCellRole[] = ["buffer", "clock_buffer", "delay", "antenna"];

export type PnrInstanceSource = "logic" | "tie" | "tap" | "endcap" | "cts" | "drv" | "hold" | "fill" | "decap" | "spacer" | "antenna";
export const PHYSICAL_SOURCES: PnrInstanceSource[] = ["tap", "endcap", "fill", "decap", "spacer", "antenna"];

export interface PnrInstance {
  name: string;
  cell: string;
  role: StdCellRole;
  source: PnrInstanceSource;
  /** Lower-left of the placed (oriented) cell, nm. */
  x: number;
  y: number;
  orientation: RowOrientation;
  /** Row index; -1 while unplaced. */
  row: number;
  placed: boolean;
  /** Taps and end caps: never moved. */
  fixed: boolean;
  /** Signal connections of a physical cell outside the timing netlist (an antenna diode). */
  pins?: Record<string, string>;
}

export interface PnrRow {
  name: string;
  index: number;
  x: number;
  y: number;
  sites: number;
  /** Even rows upright, odd rows flipped, so neighbouring rows share their rails. */
  orientation: "N" | "FS";
}

/** A DEF TRACKS statement: `X` tracks are vertical lines (a V layer), `Y` horizontal ones. */
export interface PnrTrack {
  layer: LayerName;
  direction: "H" | "V";
  start: number;
  count: number;
  step: number;
  width: number;
}

export type PnrSide = "N" | "S" | "E" | "W";

export interface PnrIoPin {
  name: string;
  net: string;
  direction: "input" | "output";
  side: PnrSide;
  layer: LayerName;
  box: Box;
  /** Centre, nm. */
  x: number;
  y: number;
}

export interface PnrShape extends Box {
  net: string;
  layer: LayerName;
  shape: "FOLLOWPIN" | "STRIPE";
}

export interface PnrViaRect extends Box {
  layer: LayerName;
}

/** One cut level, centred on its origin. */
export interface PnrViaDef {
  name: string;
  lower: LayerName;
  cut: LayerName;
  upper: LayerName;
  rects: PnrViaRect[];
}

export interface PnrViaInstance {
  net: string;
  via: string;
  lower: LayerName;
  x: number;
  y: number;
}

export interface PnrPowerGrid {
  supply: string;
  ground: string;
  rails: PnrShape[];
  straps: PnrShape[];
  vias: PnrViaInstance[];
  viaDefs: PnrViaDef[];
}

export interface PnrRouteSegment {
  layer: LayerName;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
}

/** A wire the router keeps as it is (DEF `+ FIXED`): the clock trunks and branches. */
export interface PnrFixedRoute {
  net: string;
  segments: PnrRouteSegment[];
  vias: PnrViaInstance[];
}

export interface PnrFloorplan {
  die: Box;
  core: Box;
  siteName: string;
  siteWidth: number;
  rowHeight: number;
  rows: PnrRow[];
  tracks: PnrTrack[];
  pins: PnrIoPin[];
  maxRouteLayer: LayerName;
  powerStrapLayers: LayerName[];
}

export interface PnrClockTreeInfo {
  net: string;
  buffers: string[];
  /** Every net of the tree, the clock's own included. */
  nets: string[];
  depth: number;
  skewBoundNs: number;
}

export interface PnrDesign {
  name: string;
  netlist: StaNetlist;
  floorplan: PnrFloorplan;
  instances: PnrInstance[];
  powerGrid: PnrPowerGrid | null;
  fixedRoutes: PnrFixedRoute[];
  clockTree?: PnrClockTreeInfo;
  /** The placer's density bins, kept so later steps (pin-access spacers) never move a cell across one. */
  bins?: { width: number; maxDensity: number };
  /** Per row, the pin-access pattern chosen for every cell (`selectRowPinPatterns`). */
  pinAccess?: RowPinChoice[][];
  warnings: string[];
}

/** The library, the package and (optionally) its pin-access table. */
export interface PnrContext {
  lib: StdCellLibrary;
  pdk: Pdk;
  pinAccess?: PinAccessTable;
}

export interface Ctx extends PnrContext {
  cfg: PdkStdCellConfig;
  rules: DrcRules;
  g: number;
  siteW: number;
  rowH: number;
  masters: Map<string, StdCellMaster>;
}

const ctxCache = new WeakMap<PnrContext, Ctx>();
export function prep(c: PnrContext): Ctx {
  const hit = ctxCache.get(c);
  if (hit) return hit;
  const rules = deriveRules(c.pdk);
  const g = rules.grid && rules.grid > 0 ? rules.grid : c.lib.grid;
  const out: Ctx = { ...c, cfg: c.lib.config, rules, g, siteW: c.lib.site.width, rowH: c.lib.site.height, masters: new Map(c.lib.cells.map((m) => [m.name, m])) };
  ctxCache.set(c, out);
  return out;
}

export function master(ctx: Ctx, name: string): StdCellMaster {
  const m = ctx.masters.get(name);
  if (!m) throw new Error(`Cell ${name} is not in the library ${ctx.lib.libraryName}. Map the design onto the package's cells, or add the cell to its LEF.`);
  return m;
}

export const layerLabel = (pdk: Pick<Pdk, "layout">, l: LayerName) => pdk.layout?.layers?.[l]?.name ?? l;

export function signalPins(m: StdCellMaster) {
  return m.pins.filter((p) => p.signal);
}

/** The single signal input and output of a buffer-like cell. */
export function bufferPins(m: StdCellMaster): { input: string; output: string } {
  const ins = signalPins(m).filter((p) => p.direction === "INPUT");
  const outs = signalPins(m).filter((p) => p.direction === "OUTPUT");
  if (ins.length !== 1 || outs.length !== 1)
    throw new Error(`${m.name} is listed as a buffer or delay cell but has ${ins.length} signal inputs and ${outs.length} outputs. List a cell with one input and one output in layout.stdCells.`);
  return { input: ins[0].name, output: outs[0].name };
}

export function sourceOfRole(role: StdCellRole): PnrInstanceSource {
  if (role === "tie_hi" || role === "tie_lo") return "tie";
  if (role === "tap") return "tap";
  if (role === "endcap") return "endcap";
  if (role === "fill") return "fill";
  if (role === "decap") return "decap";
  if (role === "antenna") return "antenna";
  return "logic";
}

export const isPhysical = (i: PnrInstance) => PHYSICAL_SOURCES.includes(i.source);

/** A copy of a design with its arrays copied (instances as new objects), safe to edit. */
export function cloneDesign(d: PnrDesign): PnrDesign {
  return {
    ...d,
    netlist: { ...d.netlist, ports: d.netlist.ports.map((p) => ({ ...p })), instances: d.netlist.instances.map((i) => ({ ...i, pins: { ...i.pins } })) },
    floorplan: { ...d.floorplan },
    instances: d.instances.map((i) => ({ ...i })),
    fixedRoutes: [...d.fixedRoutes],
    warnings: [...d.warnings],
    ...(d.pinAccess ? { pinAccess: d.pinAccess.map((r) => [...r]) } : {}),
  };
}


export function routeLayersUpTo(cfg: PdkStdCellConfig, max: LayerName): PdkStdCellRouteLayer[] {
  return cfg.routeLayers.filter((l) => metalIndex(l.layer) >= 0 && metalIndex(l.layer) <= metalIndex(max)).sort((a, b) => metalIndex(a.layer) - metalIndex(b.layer));
}


/** A via definition of one cut level filling a w x h crossing with as many cuts as fit. */
export function viaDef(ctx: Ctx, lower: LayerName, cut: LayerName, upper: LayerName, w: number, h: number): PnrViaDef {
  const s = ctx.rules.cutSize?.[cut] ?? ctx.rules.minWidth[cut] ?? ctx.g * 20;
  const sp = ctx.rules.minSpacing[cut] ?? s;
  const eLo = enclosure(ctx.rules, cut, lower);
  const eHi = enclosure(ctx.rules, cut, upper);
  const e = Math.max(eLo, eHi);
  const fit = (len: number) => Math.max(1, Math.floor((len - 2 * e + sp) / (s + sp)));
  const nx = fit(w), ny = fit(h);
  const g = ctx.g;
  const ax = nx * s + (nx - 1) * sp, ay = ny * s + (ny - 1) * sp;
  const x0 = Math.floor(-ax / 2 / g) * g, y0 = Math.floor(-ay / 2 / g) * g;
  const x1 = x0 + ax, y1 = y0 + ay;
  const pad = (layer: LayerName, enc: number): PnrViaRect => {
    const mw = ctx.rules.minWidth[layer] ?? 0;
    const bw = Math.max(w, ax + 2 * enc, mw), bh = Math.max(h, ay + 2 * enc, mw);
    const hx = Math.floor(bw / 2 / g) * g, hy = Math.floor(bh / 2 / g) * g;
    const px1 = Math.min(-hx, x0 - enc), px2 = Math.max(bw - hx, x1 + enc);
    const py1 = Math.min(-hy, y0 - enc), py2 = Math.max(bh - hy, y1 + enc);
    return { layer, x1: px1, y1: py1, x2: px2, y2: py2 };
  };
  const rects: PnrViaRect[] = [pad(lower, eLo), pad(upper, eHi)];
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) rects.push({ layer: cut, x1: x0 + i * (s + sp), y1: y0 + j * (s + sp), x2: x0 + i * (s + sp) + s, y2: y0 + j * (s + sp) + s });
  return { name: `pnr_${cut}_${w}x${h}`, lower, cut, upper, rects };
}


// =====================================================================================
// Geometry of placed cells
// =====================================================================================

const pinCentreCache = new WeakMap<StdCellMaster, Map<string, { x: number; y: number }>>();
/** A pin's centre in the oriented cell (its first shape on the pin-access layer, else its first shape, else the cell's centre). */
export function pinOffset(ctx: Ctx, m: StdCellMaster, pin: string, o: RowOrientation): { x: number; y: number } {
  let cache = pinCentreCache.get(m);
  if (!cache) pinCentreCache.set(m, (cache = new Map()));
  const key = `${pin}\u0000${o}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const p = m.pins.find((q) => q.name === pin);
  const s = p?.shapes.find((q) => q.layer === ctx.cfg.pinAccessLayer) ?? p?.shapes[0];
  const b = s ? orientBox(s, o, m.width, m.height) : { x1: 0, y1: 0, x2: m.width, y2: m.height };
  const v = { x: (b.x1 + b.x2) / 2, y: (b.y1 + b.y2) / 2 };
  cache.set(key, v);
  return v;
}

export function pinPoint(ctx: Ctx, inst: PnrInstance, pin: string): { x: number; y: number } {
  const o = pinOffset(ctx, master(ctx, inst.cell), pin, inst.orientation);
  return { x: inst.x + o.x, y: inst.y + o.y };
}

/** Every signal node of the netlist (`inst/pin` or a port) at its placed position, per net, with its driver. */
export function netPins(design: PnrDesign, ctx: Ctx): Map<string, { driver: string | null; nodes: { node: string; x: number; y: number }[] }> {
  const byInst = new Map(design.instances.map((i) => [i.name, i]));
  const pinOf = new Map(design.floorplan.pins.map((p) => [p.name, p]));
  const nets = new Map<string, { driver: string | null; nodes: { node: string; x: number; y: number }[] }>();
  const at = (n: string) => {
    let e = nets.get(n);
    if (!e) nets.set(n, (e = { driver: null, nodes: [] }));
    return e;
  };
  for (const p of design.netlist.ports) {
    if (p.use === "power" || p.use === "ground") continue;
    const io = pinOf.get(p.name);
    if (!io) continue;
    const e = at(p.net ?? p.name);
    e.nodes.push({ node: p.name, x: io.x, y: io.y });
    if (p.direction === "input") e.driver = p.name;
  }
  for (const inst of design.netlist.instances) {
    const pi = byInst.get(inst.name);
    if (!pi || !pi.placed) throw new Error(`${inst.name} is not placed. Run placeStandardCells before estimating wires or timing.`);
    const m = master(ctx, inst.cell);
    for (const [pin, net] of Object.entries(inst.pins)) {
      const mp = m.pins.find((q) => q.name === pin);
      if (!mp || !mp.signal) continue;
      const pt = pinPoint(ctx, pi, pin);
      const e = at(net);
      const node = `${inst.name}/${pin}`;
      e.nodes.push({ node, x: pt.x, y: pt.y });
      if (mp.direction === "OUTPUT") e.driver = node;
    }
  }
  return nets;
}


/** The power grid's metal and cuts on the pin-access layers (straps, rails, via stacks): what a landing must clear. */
function powerGridAccessShapes(design: PnrDesign, table: PinAccessTable): RowFixedShape[] {
  const pg = design.powerGrid;
  if (!pg) return [];
  const layers = new Set<LayerName>([table.accessViaLayer, table.firstRouteLayer]);
  const out: RowFixedShape[] = [];
  for (const s of [...pg.rails, ...pg.straps]) if (layers.has(s.layer)) out.push({ layer: s.layer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 });
  // A strap on the layer just above the first routing layer (a grid kept low by maxRouteLayer) covers the
  // landings under it: one there could not rise and, among its neighbours' pins, often not leave at all.
  const above = METAL_STACK[METAL_STACK.indexOf(table.firstRouteLayer) + 1];
  for (const s of pg.straps) if (s.layer === above) out.push({ layer: table.firstRouteLayer, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2 });
  const defs = new Map(pg.viaDefs.map((d) => [d.name, d]));
  for (const v of pg.vias)
    for (const r of defs.get(v.via)?.rects ?? []) if (layers.has(r.layer)) out.push({ layer: r.layer, x1: r.x1 + v.x, y1: r.y1 + v.y, x2: r.x2 + v.x, y2: r.y2 + v.y });
  return out;
}

/**
 * One pin-access pattern per placed cell of every row (`selectRowPinPatterns`). Where two
 * neighbours' patterns all clash, the right one is flipped (N/FN, FS/S) when its symmetry allows,
 * else a one-site filler is opened between them by shifting a run of abutting cells into the
 * nearest gap of the same density bin.
 */
export function assignPinAccess(design: PnrDesign, ctx: Ctx): { design: PnrDesign; ok: boolean; problems: string[]; spacers: string[]; flips: string[] } {
  const table = ctx.pinAccess;
  if (!table) return { design, ok: true, problems: [], spacers: [], flips: [] };
  const out = design;
  out.instances = out.instances.filter((i) => i.source !== "spacer");
  const fp = out.floorplan;
  const problems: string[] = [], spacers: string[] = [], flips: string[] = [];
  const entries = new Set(table.entries.map((e) => `${e.cell}\u0000${e.orientation}`));
  const one = ctx.cfg.fillCells.map((c) => ctx.masters.get(c)).filter((m): m is StdCellMaster => !!m && m.sites === 1).sort((a, b) => cmp(a.name, b.name))[0];
  const names = new Set(out.instances.map((i) => i.name));
  const binW = out.bins?.width ?? Infinity;
  const choices: RowPinChoice[][] = [];
  const binOf = (x: number) => Math.floor((x - fp.core.x1) / binW);
  /**
   * Moves `cell` one site toward `dir`, with the cells abutting it on that side, within its density
   * bin, and keeps the site it leaves with a one-site filler where a neighbour abutted it there.
   */
  const moveOneSite = (cell: PnrInstance, inRow: PnrInstance[], dir: 1 | -1): boolean => {
    const sitesW = ctx.siteW;
    const width = (i: PnrInstance) => master(ctx, i.cell).width;
    const chain: PnrInstance[] = [];
    let k = inRow.indexOf(cell);
    const bin = binOf(cell.x);
    for (;;) {
      const i = inRow[k];
      if (i.fixed) return false;
      chain.push(i);
      const ni = inRow[k + dir];
      if (!ni || (dir === 1 ? ni.x > i.x + width(i) : ni.x + width(ni) < i.x)) break;
      k += dir;
    }
    const last = chain[chain.length - 1];
    if (dir === 1) {
      const next = inRow[inRow.indexOf(last) + 1];
      const end = last.x + width(last);
      if (end + sitesW > Math.min(next ? next.x : fp.core.x2, fp.core.x1 + (bin + 1) * binW, fp.core.x2) || binOf(end - 1) !== bin) return false;
    } else {
      const before = inRow[inRow.indexOf(last) - 1];
      if (last.x - sitesW < Math.max(before ? before.x + width(before) : fp.core.x1, fp.core.x1 + bin * binW) || binOf(last.x - sitesW) !== bin) return false;
    }
    const neighbour = inRow[inRow.indexOf(cell) - dir];
    const abutted = !!neighbour && (dir === 1 ? neighbour.x + width(neighbour) === cell.x : cell.x + width(cell) === neighbour.x);
    const vacated = dir === 1 ? cell.x : cell.x + width(cell) - sitesW;
    for (const i of chain) i.x += dir * sitesW;
    if (abutted && one) {
      const row = fp.rows.find((r) => r.index === cell.row)!;
      let nm = `PA_SPACER_${row.index}_${vacated}`;
      for (let n = 1; names.has(nm); n++) nm = `PA_SPACER_${row.index}_${vacated}_${n}`;
      names.add(nm);
      const o: RowOrientation = allowedOrientations(one).includes(row.orientation) ? row.orientation : "N";
      out.instances.push({ name: nm, cell: one.name, role: one.role, source: "spacer", x: vacated, y: row.y, orientation: o, row: row.index, placed: true, fixed: false });
      spacers.push(nm);
    }
    return true;
  };
  const flipOf = (o: RowOrientation): RowOrientation => (o === "N" ? "FN" : o === "FN" ? "N" : o === "FS" ? "S" : "FS");
  const gridShapes = powerGridAccessShapes(out, table);
  for (const row of fp.rows) {
    let done = false;
    // The grid's shapes on the access layers near this row, in its coordinates.
    const fixed: RowFixedShape[] = gridShapes.filter((g) => g.y2 > row.y - ctx.rowH && g.y1 < row.y + 2 * ctx.rowH).map((g) => ({ ...g, y1: g.y1 - row.y, y2: g.y2 - row.y }));
    const select = (list: PnrInstance[]) => selectRowPinPatterns(list.map((i) => ({ instName: i.name, cell: i.cell, x: i.x, orientation: i.orientation })), table, ctx.rules, fixed);
    for (let attempt = 0; attempt < 4 * (out.instances.length + 4) && !done; attempt++) {
      const inRow = out.instances.filter((i) => i.placed && i.row === row.index).sort((a, b) => a.x - b.x || cmp(a.name, b.name));
      const sel = select(inRow);
      if (sel.ok) {
        choices[row.index] = sel.choices;
        done = true;
        break;
      }
      const c = sel.conflict;
      if (c.fixed) {
        // A cell whose every pattern lands on the power grid: flip it, else move it one site.
        const cell = inRow.find((i) => i.name === c.rightInst)!;
        if (!cell.fixed && !flips.includes(cell.name)) {
          const o = flipOf(cell.orientation);
          if (allowedOrientations(master(ctx, cell.cell)).includes(o) && entries.has(`${cell.cell}\u0000${o}`)) {
            const was = cell.orientation;
            cell.orientation = o;
            const again = select(inRow);
            if (again.ok || !again.conflict.fixed || again.conflict.rightInst !== cell.name) {
              flips.push(cell.name);
              continue;
            }
            cell.orientation = was;
          }
        }
        if (!cell.fixed && one && moveOneSite(cell, inRow, 1)) continue;
        if (!cell.fixed && one && moveOneSite(cell, inRow, -1)) continue;
        problems.push(`${c.reason} ${c.fix}`);
        break;
      }
      if (c.leftInst === c.rightInst) {
        problems.push(`${c.reason} ${c.fix}`);
        break;
      }
      const right = inRow.find((i) => i.name === c.rightInst)!;
      const left = inRow.find((i) => i.name === c.leftInst)!;
      // a flip first
      if (!right.fixed && !flips.includes(right.name)) {
        const o = flipOf(right.orientation);
        if (allowedOrientations(master(ctx, right.cell)).includes(o) && entries.has(`${right.cell}\u0000${o}`)) {
          const was = right.orientation;
          right.orientation = o;
          const again = select(inRow);
          if (again.ok || again.conflict.leftInst !== c.leftInst || again.conflict.rightInst !== c.rightInst) {
            flips.push(right.name);
            continue;
          }
          right.orientation = was;
        }
      }
      // then a one-site spacer
      if (!one) {
        problems.push(`${c.reason} The package has no one-site fill cell to open a gap: add one to layout.stdCells.fillCells.`);
        break;
      }
      const sitesW = ctx.siteW;
      const gapNow = right.x - (left.x + master(ctx, left.cell).width);
      let moved = false;
      {
        const shift = (dir: 1 | -1): boolean => {
          const start = inRow.indexOf(dir === 1 ? right : left);
          const chain: PnrInstance[] = [];
          const bin = binOf(dir === 1 ? right.x : left.x);
          let k = start;
          for (;;) {
            const i = inRow[k];
            if (i.fixed) return false;
            chain.push(i);
            const nk = k + dir;
            const ni = inRow[nk];
            const iEnd = i.x + master(ctx, i.cell).width;
            if (!ni) break;
            const niEnd = ni.x + master(ctx, ni.cell).width;
            if (dir === 1 ? ni.x > iEnd : niEnd < i.x) break;
            k = nk;
          }
          const last = chain[chain.length - 1];
          if (dir === 1) {
            const lastEnd = last.x + master(ctx, last.cell).width;
            const next = inRow[inRow.indexOf(last) + 1];
            const limit = Math.min(next ? next.x : fp.core.x2, fp.core.x1 + (bin + 1) * binW, fp.core.x2);
            if (lastEnd + sitesW > limit || binOf(lastEnd - 1) !== bin) return false;
          } else {
            const prev = inRow[inRow.indexOf(last) - 1];
            const limit = Math.max(prev ? prev.x + master(ctx, prev.cell).width : fp.core.x1, fp.core.x1 + bin * binW);
            if (last.x - sitesW < limit || binOf(last.x) !== bin) return false;
          }
          for (const i of chain) i.x += dir * sitesW;
          return true;
        };
        moved = shift(1) || shift(-1);
      }
      if (!moved) {
        problems.push(`${c.reason} No room to open a one-site gap between ${left.name} and ${right.name} in their bin: lower the utilization or maxBinDensity.`);
        break;
      }
      if (gapNow > 0) continue;
      let nm = `PA_SPACER_${row.index}_${left.x + master(ctx, left.cell).width}`;
      for (let k = 1; names.has(nm); k++) nm = `PA_SPACER_${row.index}_${left.x + master(ctx, left.cell).width}_${k}`;
      names.add(nm);
      const o: RowOrientation = allowedOrientations(one).includes(row.orientation) ? row.orientation : "N";
      out.instances.push({ name: nm, cell: one.name, role: one.role, source: "spacer", x: left.x + master(ctx, left.cell).width, y: row.y, orientation: o, row: row.index, placed: true, fixed: false });
      spacers.push(nm);
    }
    if (!done && !problems.length) problems.push(`Row ${row.name}: the pin-access patterns could not be resolved. Lower the utilization.`);
  }
  out.pinAccess = choices;
  return { design: out, ok: problems.length === 0, problems, spacers, flips };
}

// ---------- ECO placement: new cells into the nearest free sites, nothing else moves ----------

export function occupancy(design: PnrDesign, ctx: Ctx): [number, number][][] {
  const occ: [number, number][][] = design.floorplan.rows.map(() => []);
  for (const i of design.instances) if (i.placed && i.row >= 0) occ[i.row].push([i.x, i.x + master(ctx, i.cell).width]);
  for (const r of occ) r.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return occ;
}

export function ecoPlace(design: PnrDesign, ctx: Ctx, occ: [number, number][][], inst: PnrInstance, tx: number, ty: number) {
  const fp = design.floorplan;
  const m = master(ctx, inst.cell);
  const w = m.width;
  const xt = tx - w / 2, yt = ty - ctx.rowH / 2;
  const ok = allowedOrientations(m);
  const rows = fp.rows.filter((r) => ok.includes(r.orientation)).sort((a, b) => Math.abs(a.y - yt) - Math.abs(b.y - yt) || a.index - b.index);
  let best: { row: PnrRow; x: number } | null = null, bestCost = Infinity;
  for (const r of rows) {
    const dy = Math.abs(r.y - yt);
    if (dy >= bestCost) break;
    let start = fp.core.x1;
    const list = occ[r.index];
    for (let k = 0; k <= list.length; k++) {
      const end = k < list.length ? list[k][0] : fp.core.x2;
      if (end - start >= w) {
        let x = r.x + Math.round((xt - r.x) / ctx.siteW) * ctx.siteW;
        x = Math.min(Math.max(x, start), end - w);
        const cost = Math.abs(x - xt) + dy;
        if (cost < bestCost) {
          bestCost = cost;
          best = { row: r, x };
        }
      }
      if (k < list.length) start = Math.max(start, list[k][1]);
    }
  }
  if (!best) throw new Error(`No free sites left for ${inst.name} (${inst.cell}). Lower the utilization or maxBinDensity so the repair steps find room.`);
  inst.x = best.x;
  inst.y = best.row.y;
  inst.row = best.row.index;
  inst.orientation = best.row.orientation;
  inst.placed = true;
  const list = occ[best.row.index];
  list.push([best.x, best.x + w]);
  list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

/** Moves the instances of the netlist that the design does not have yet into it (unplaced), and drops the ones the netlist lost. */
export function syncInstances(design: PnrDesign, ctx: Ctx, source: PnrInstanceSource): PnrInstance[] {
  const have = new Set(design.instances.map((i) => i.name));
  const inNet = new Set(design.netlist.instances.map((i) => i.name));
  design.instances = design.instances.filter((i) => isPhysical(i) || inNet.has(i.name));
  const added: PnrInstance[] = [];
  for (const inst of design.netlist.instances) {
    if (have.has(inst.name)) continue;
    const m = master(ctx, inst.cell);
    const pi: PnrInstance = { name: inst.name, cell: inst.cell, role: m.role, source, x: 0, y: 0, orientation: "N", row: -1, placed: false, fixed: false };
    design.instances.push(pi);
    added.push(pi);
  }
  return added;
}


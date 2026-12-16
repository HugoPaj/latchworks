// Magic's layout commands for the Tcl interpreter (`core/tcl.ts`), over Latchworks' layout
// model: enough of Magic's command set that layout scripts written for Magic run unchanged,
// such as Tiny Tapeout's analog project template (def read, box, paint, label, port, save,
// gds write, lef write). Pure: files go through the interpreter's `TclFs`.
//
// Units: a value with a suffix is read as written ("2um", "0.25u", "500nm"); a bare number is
// in the unit `snap` / `units` set: lambda by default, as in Magic. The three packages' Magic
// techs share one scale (lambda = 10 nm, internal unit = 5 nm, the manufacturing grid), so
// lambda here is twice the package's grid and the internal unit the grid itself. Values the
// commands give back (`box values`, `box width`) are in that same unit; `box` with no
// arguments gives microns.
//
// Layers: Magic's names (met4, metal4, m4, li, locali, poly, nwell, via2, mcon, ...) are read
// through the package's own mask-layer names (`layout.layers[*].name`), so "met4" is SKY130's
// met4 and GF180MCU's Metal4 whatever the layout layer under it is called. A Latchworks layer
// name in capitals (MET4) is the layout layer itself.

import { addLabel, addPin } from "./layout-edit.ts";
import { withUpdatedBounds } from "./layout-instance.ts";
import { runDrc } from "./layout-drc.ts";
import { exportGds, gdsToLayout } from "./layout-gds.ts";
import { bboxOf, overlaps, subtract } from "./layout-spatial.ts";
import { CUT_LINKS, LAYER, deriveRules, isLayer, layoutExtentProblem, newShapeId, type Box, type LayerName, type LayoutCell, type LayoutRect } from "./layout-types.ts";
import { cutArray } from "./layout-edit.ts";
import { parseDefPins } from "./harness.ts";
import { formatLef, layoutToLefMacro, type LefDirection, type LefUse } from "./macro-char.ts";
import type { Pdk } from "./pdk.ts";
import { formatList, parseList, Tcl, TclError, wrongArgs, type TclHost } from "./tcl.ts";

export type MagicUnits = "lambda" | "internal" | "user" | "microns";

/** A port's Magic properties (`port use`, `port class`, `port connections`, `port index`). */
export interface MagicPort {
  index: number;
  use?: string;
  class?: string;
  connections?: string;
}

/** A file a script wrote. */
export interface MagicWrite {
  path: string;
  kind: "gds" | "lef" | "mag";
  cell: string;
}

export interface MagicOptions {
  pdk: Pdk;
  /** The cell to start editing (the open cell in the app, a project cell in the CLI); an empty one when left out. */
  cell?: LayoutCell;
  /** A project's cell layouts by name, for `load`. */
  loadCell?: (name: string) => LayoutCell | null;
  /** The timestamp written into .mag files (seconds; 0 when left out). */
  timestamp?: number;
}

const PORT_USES = ["default", "analog", "signal", "digital", "power", "ground", "clock", "reset", "scan", "tieoff"];
const PORT_CLASSES = ["default", "input", "output", "tristate", "bidirectional", "inout", "feedthrough", "feedthru"];
const DIRS: Record<string, [number, number]> = {
  n: [0, 1], north: [0, 1], up: [0, 1], top: [0, 1],
  s: [0, -1], south: [0, -1], down: [0, -1], bottom: [0, -1],
  e: [1, 0], east: [1, 0], right: [1, 0],
  w: [-1, 0], west: [-1, 0], left: [-1, 0],
};

/** An empty layout cell on the package. */
export function emptyCell(name: string, pdk: Pdk): LayoutCell {
  const rules = deriveRules(pdk);
  return { name, pdk: pdk.id, lambda: rules.lambda, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 }, rules, notes: [] };
}

/**
 * Magic's layer names on a package: each name (lower case) to the layout layers painting it
 * puts down (a contact puts down its cut and the layers it joins).
 */
export function magicLayerNames(pdk: Pdk): Map<string, LayerName[]> {
  const out = new Map<string, LayerName[]>();
  const put = (name: string, layers: LayerName[]) => {
    const k = name.toLowerCase();
    if (!out.has(k)) out.set(k, layers);
  };
  const layers = pdk.layout?.layers ?? {};
  const metalNo = new Map<LayerName, string>();
  for (const [l, m] of Object.entries(layers) as [LayerName, { name: string }][]) {
    const n = m.name;
    const met = /^(?:met|metal)(\d+)$/i.exec(n);
    const top = /^topmetal(\d+)$/i.exec(n);
    if (met) {
      metalNo.set(l, met[1]);
      for (const a of [`metal${met[1]}`, `met${met[1]}`, `m${met[1]}`]) put(a, [l]);
    } else if (top) {
      metalNo.set(l, `t${top[1]}`);
      for (const a of [`topmetal${top[1]}`, `tm${top[1]}`]) put(a, [l]);
    } else if (/^li1?$/i.test(n)) {
      metalNo.set(l, "li");
      for (const a of ["li", "li1", "locali"]) put(a, [l]);
    }
    if (l === "POLY") for (const a of ["poly", "p", "polysilicon"]) put(a, ["POLY"]);
    if (l === "NWELL") for (const a of ["nwell", "nw"]) put(a, ["NWELL"]);
  }
  // Contacts: Magic's contact types put down the cut and both layers it joins.
  for (const [cut, links] of CUT_LINKS) {
    if (!layers[cut] || cut === "CONT") continue;
    const [lo, hi] = links;
    const k = metalNo.get(lo);
    const both: LayerName[] = [cut, lo, hi];
    if (k === "li") for (const a of ["mcon", "viali", "vial", "v0", "m1c"]) put(a, both);
    else if (k && /^\d+$/.test(k)) {
      put(`via${k}`, both);
      put(`v${k}`, both);
      if (k === "1") for (const a of ["via", "m2contact", "m2c"]) put(a, both);
      else put(`m${Number(k) + 1}contact`, both);
    }
  }
  if (layers.CONT) {
    const m1 = (["MET1"] as LayerName[]).filter((l) => layers[l]);
    for (const a of ["polycont", "pc", "pcontact"]) put(a, ["CONT", "POLY", ...m1]);
    if (layers.DIFF) {
      for (const a of ["ndiffc", "ndc", "ndcontact"]) put(a, ["CONT", "DIFF", ...(layers.NIMP ? (["NIMP"] as LayerName[]) : []), ...m1]);
      for (const a of ["pdiffc", "pdc", "pdcontact"]) put(a, ["CONT", "DIFF", ...(layers.PIMP ? (["PIMP"] as LayerName[]) : []), ...m1]);
    }
  }
  if (layers.DIFF) {
    for (const a of ["ndiff", "ndiffusion", "nd"]) put(a, ["DIFF", ...(layers.NIMP ? (["NIMP"] as LayerName[]) : [])]);
    for (const a of ["pdiff", "pdiffusion", "pd"]) put(a, ["DIFF", ...(layers.PIMP ? (["PIMP"] as LayerName[]) : [])]);
  }
  // Every package name as written ("Metal4", "licon1", "prBoundary").
  for (const [l, m] of Object.entries(layers) as [LayerName, { name: string }][]) if (l !== "BOUNDARY") put(m.name, [l]);
  return out;
}

/** The type name a Magic .mag file uses for a layout layer on the package, or null when it has none here. */
function magTypeName(pdk: Pdk, layer: LayerName): string | null {
  const n = pdk.layout?.layers?.[layer]?.name ?? "";
  const met = /^(?:met|metal)(\d+)$/i.exec(n);
  if (met) return `metal${met[1]}`;
  if (/^li1?$/i.test(n)) return "locali";
  if (layer === "POLY") return "poly";
  if (layer === "NWELL") return "nwell";
  return null;
}

/** The Magic tech the package's sign-off decks use (`sky130A`), from its magicrc file; null when it names none. */
export function magicTechName(pdk: Pdk): string | null {
  const f = (pdk.layout?.signoff as { magic?: { file?: string } } | undefined)?.magic?.file;
  const m = f ? /([^/]+)\.magicrc$/.exec(f) : null;
  return m ? m[1] : null;
}

const um = (nm: number) => Number((nm / 1000).toFixed(4));

/**
 * The state of a Magic session: the cell being edited (and others loaded), the box, the last
 * label, port properties, the units and what was written.
 */
export class MagicSession {
  pdk: Pdk;
  cell: LayoutCell;
  cells = new Map<string, LayoutCell>();
  box: Box | null = null;
  units: MagicUnits = "lambda";
  ports = new Map<string, Map<string, MagicPort>>();
  fixed = new Map<string, Box>();
  /** The cells that came from the layout editor (the starting cell, the project's cells `load` reads). */
  editorCells = new Set<string>();
  props = new Map<string, Map<string, string>>();
  labelBoxes = new Map<string, Box>();
  /** Label sizes (nm) given to `label`, for .mag files. */
  labelSizes = new Map<string, number>();
  /** Labels a DEF made: Magic marks them sticky ("s") in .mag files. */
  stickyLabels = new Set<string>();
  lastPort: string | null = null;
  selection: string[] = [];
  written: MagicWrite[] = [];
  /** Cells `save` / `writeall` stored (the CLI's --save and the app keep the last one). */
  saved = new Set<string>();
  layers: Map<string, LayerName[]>;
  opts: MagicOptions;
  /** How many changes the script made to cells (paint, labels, pins, names, loads). */
  edits = 0;

  constructor(opts: MagicOptions) {
    this.opts = opts;
    this.pdk = opts.pdk;
    this.cell = opts.cell ? { ...opts.cell } : emptyCell("(UNNAMED)", opts.pdk);
    this.cells.set(this.cell.name, this.cell);
    if (opts.cell) this.editorCells.add(this.cell.name);
    this.layers = magicLayerNames(opts.pdk);
    // A cell placed in a shuttle area keeps the area's outline as its fixed box.
    if (this.cell.harness) this.fixed.set(this.cell.name, this.cell.harness.die);
  }

  get grid(): number {
    return this.cell.rules.grid && this.cell.rules.grid > 0 ? this.cell.rules.grid : 5;
  }
  get lambdaNm(): number {
    return 2 * this.grid;
  }
  unitNm(u: MagicUnits = this.units): number {
    return u === "microns" ? 1000 : u === "internal" ? this.grid : this.lambdaNm;
  }

  /** A length as Magic reads it: "2um", "0.25u", "500nm", "40i", "20l", or a bare number in the current units. In nm. */
  length(v: string): number {
    const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(um|u|µm|microns?|nm|mm|i|internal|l|lambda|g|grid)?\s*$/.exec(v);
    if (!m) throw new TclError(`"${v}" is not a length. Write a number with a unit, like 2um, 0.5u or 100nm (a bare number is in ${this.units}).`);
    const x = Number(m[1]);
    const u = m[2];
    const scale = !u ? this.unitNm() : u === "nm" ? 1 : u === "mm" ? 1e6 : u === "i" || u === "internal" ? this.grid : u === "l" || u === "lambda" ? this.lambdaNm : u === "g" || u === "grid" ? this.unitNm() : 1000;
    return Math.round(x * scale);
  }

  /** A length in nm as the current units write it. */
  show(nm: number): string {
    const v = nm / this.unitNm();
    return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(6)));
  }

  needBox(): Box {
    if (!this.box) throw new TclError("There is no box yet. Set one with box llx lly urx ury (for example box 0 0 10um 10um), then run the command again.");
    return this.box;
  }

  /** The layout layers a Magic layer name stands for. */
  layerOf(name: string): { layers: LayerName[]; sticky: boolean } {
    let n = name.trim();
    let sticky = false;
    if (n.startsWith("-")) {
      sticky = true;
      n = n.slice(1);
    }
    const hit = this.layers.get(n.toLowerCase());
    if (hit && n !== n.toUpperCase()) return { layers: hit, sticky };
    if (isLayer(n) && this.cell.rules) return { layers: [n], sticky };
    if (hit) return { layers: hit, sticky };
    const known = [...this.layers.keys()].filter((k) => /^(met|metal|m|li|poly|via|nwell|mcon)/.test(k)).slice(0, 18);
    throw new TclError(`"${name}" is not a layer of ${this.pdk.manifest.name}. Use one of: ${known.join(", ")}${known.length ? ", ..." : ""}, or a Latchworks layer name such as MET1.`);
  }

  portsOf(cell = this.cell): Map<string, MagicPort> {
    let m = this.ports.get(cell.name);
    if (!m) {
      m = new Map();
      cell.ports.forEach((p, i) => m!.set(p, { index: i }));
      this.ports.set(cell.name, m);
    }
    return m;
  }

  /**
   * Puts an edited cell in place: its box (the fixed box, else what is drawn) and the cell map. A cell
   * of the layout editor's with a BOUNDARY (a project's generated layout) keeps the editor's bounds, two
   * lambda round what is drawn with the BOUNDARY on them, so a script leaves its outline as any other edit
   * does; a cell read from a GDS or drawn from nothing keeps Magic's.
   */
  commit(next: LayoutCell) {
    // Every edit passes here: one past any die (box 0 0 1e300um 1um; paint met1) is refused, not kept.
    const drawn0 = next.shapes.length || next.pins.length ? bboxOf([...next.shapes, ...next.pins]) : next.bbox;
    const far = layoutExtentProblem({ bbox: drawn0, labels: next.labels, pins: next.pins });
    if (far) throw new TclError(far.replace("give a smaller move or points nearer the cell", "set a box on the chip"));
    const fixed = this.fixed.get(next.name);
    let bbox: Box;
    if (fixed) bbox = fixed;
    else if (this.editorCells.has(next.name) && next.shapes.some((s) => s.layer === "BOUNDARY")) {
      this.edits++;
      this.cell = withUpdatedBounds(next, next.shapes);
      this.cells.set(this.cell.name, this.cell);
      return;
    } else {
      const drawn: Box[] = [...next.shapes.filter((s) => s.layer !== "BOUNDARY"), ...next.pins];
      bbox = drawn.length ? bboxOf(drawn) : { x1: 0, y1: 0, x2: 0, y2: 0 };
    }
    const shapes = next.shapes.map((s) => (s.layer === "BOUNDARY" && fixed ? { ...s, ...fixed } : s));
    this.edits++;
    this.cell = { ...next, shapes, bbox };
    this.cells.set(this.cell.name, this.cell);
  }

  snapBox(b: Box): Box {
    const g = this.grid;
    const s = (v: number) => Math.round(v / g) * g || 0;
    return { x1: s(Math.min(b.x1, b.x2)), y1: s(Math.min(b.y1, b.y2)), x2: s(Math.max(b.x1, b.x2)), y2: s(Math.max(b.y1, b.y2)) };
  }

  paint(layers: LayerName[], box: Box) {
    const b = this.snapBox(box);
    if (b.x2 <= b.x1 || b.y2 <= b.y1) return 0;
    const add: LayoutRect[] = [];
    for (const l of layers) {
      if (l === "BOUNDARY") continue;
      if (LAYER[l].kind === "cut") for (const c of cutArray(this.cell, l, b)) add.push({ id: newShapeId("m"), layer: l, ...c, role: "user" });
      else add.push({ id: newShapeId("m"), layer: l, ...b, role: "user" });
    }
    this.commit({ ...this.cell, shapes: [...this.cell.shapes, ...add] });
    return add.length;
  }

  erase(layers: LayerName[] | null, box: Box) {
    const b = this.snapBox(box);
    const shapes: LayoutRect[] = [];
    let n = 0;
    for (const s of this.cell.shapes) {
      if (s.layer === "BOUNDARY" || (layers && !layers.includes(s.layer)) || !overlaps(s, b) || s.role === "keepout" || s.role === "pin") {
        shapes.push(s);
        continue;
      }
      n++;
      if (LAYER[s.layer].kind === "cut" || s.points?.length) continue;
      for (const p of subtract(s, b)) if (p.x2 > p.x1 && p.y2 > p.y1) shapes.push({ ...s, id: newShapeId("m"), ...p });
    }
    this.commit({ ...this.cell, shapes });
    return n;
  }

  /** Switches to another cell (`load`): the project's, one edited before, or a new empty one. */
  load(name: string) {
    if (name === this.cell.name) return;
    const seen = this.cells.get(name);
    const project = seen ? null : (this.opts.loadCell?.(name) ?? null);
    if (project) {
      // Keyed by the cell's own name, which `commit` looks up (a project cell may be named
      // otherwise than it was asked for).
      this.editorCells.add(project.name);
      if (project.harness) this.fixed.set(project.name, project.harness.die);
    }
    const known = seen ?? project;
    this.cell = known ?? emptyCell(name, this.pdk);
    this.cells.set(name, this.cell);
    this.edits++;
    this.box = null;
  }

  rename(from: string, to: string) {
    const c = this.cells.get(from);
    if (!c) throw new TclError(`There is no cell "${from}". Cells: ${[...this.cells.keys()].join(", ")}.`);
    if (to === from) return;
    if (!/^[A-Za-z0-9_$-]+$/.test(to)) throw new TclError(`"${to}" is not a cell name the GDS can carry. Use letters, digits, "_", "$" and "-".`);
    if (this.cells.has(to)) throw new TclError(`There is already a cell "${to}". Pick another name.`);
    const next = { ...c, name: to };
    this.edits++;
    this.cells.delete(from);
    this.cells.set(to, next);
    if (this.editorCells.delete(from)) this.editorCells.add(to);
    for (const map of [this.ports, this.fixed, this.props] as Map<string, unknown>[]) {
      if (map.has(from)) {
        map.set(to, map.get(from));
        map.delete(from);
      }
    }
    const rekey = (k: string) => (k.startsWith(`${from}|`) ? `${to}|${k.slice(from.length + 1)}` : k);
    for (const m of [this.labelBoxes, this.labelSizes] as Map<string, unknown>[]) for (const [k, v] of [...m]) if (rekey(k) !== k) {
      m.delete(k);
      m.set(rekey(k), v);
    }
    this.stickyLabels = new Set([...this.stickyLabels].map(rekey));
    if (this.cell.name === from) this.cell = next;
  }

  /** Reads a DEF's die area and pins into a new cell named after its DESIGN (Magic's `def read`). */
  defRead(text: string): string {
    const design = /^\s*DESIGN\s+(\S+)\s*;/m.exec(text)?.[1] ?? "def_top";
    const def = parseDefPins(text, this.pdk);
    const cell = emptyCell(design, this.pdk);
    const missing = [...new Set(def.pins.filter((p) => !p.layer).map((p) => p.defLayer))];
    if (missing.length) throw new TclError(`The DEF puts pins on ${missing.join(", ")}, which ${this.pdk.manifest.name} has no layout layer for. Check that the DEF is for ${this.pdk.manifest.name} (run with the right --pdk).`);
    const shapes: LayoutRect[] = [{ id: newShapeId("b"), layer: "BOUNDARY", ...def.die, role: "cell" }];
    const pins = def.pins.map((p) => ({ name: p.name, net: p.name, layer: p.layer!, ...p.box }));
    for (const p of def.pins) shapes.push({ id: newShapeId("d"), layer: p.layer!, ...p.box, net: p.name, role: "user" });
    const labels = def.pins.map((p) => ({ text: p.name, layer: p.layer!, x: Math.round((p.box.x1 + p.box.x2) / 2 / this.grid) * this.grid, y: Math.round((p.box.y1 + p.box.y2) / 2 / this.grid) * this.grid }));
    const ports = new Map<string, MagicPort>();
    def.pins.forEach((p, i) => {
      ports.set(p.name, { index: i, use: p.use === "signal" ? "signal" : p.use, class: p.direction === "input" ? "input" : p.direction === "output" ? "output" : p.direction === "feedthru" ? "feedthrough" : "bidirectional" });
      this.labelBoxes.set(labelKey(design, p.name, p.layer!), p.box);
      this.stickyLabels.add(labelKey(design, p.name, p.layer!));
    });
    this.cells.delete(design);
    this.cell = cell;
    this.fixed.set(design, def.die);
    this.ports.set(design, ports);
    this.commit({ ...cell, shapes, pins, labels, ports: def.pins.map((p) => p.name) });
    this.box = null;
    const comps = Number(/^\s*COMPONENTS\s+(\d+)\s*;/m.exec(text)?.[1] ?? "0");
    return comps ? `${comps} components in the DEF are not read (only the die area and pins).` : "";
  }

  /** The LEF of the cell as Magic's `lef write` gives it: pins in port order with their class and use, BLOCK. */
  lef(opts: { hide?: boolean } = {}): string {
    const cell = this.cell;
    const ports = this.portsOf(cell);
    const directions: Record<string, LefDirection> = {};
    const power: string[] = [], ground: string[] = [];
    for (const [name, p] of ports) {
      const c = p.class;
      if (c === "input") directions[name] = "INPUT";
      else if (c === "output" || c === "tristate") directions[name] = "OUTPUT";
      else if (c === "bidirectional" || c === "inout" || c === "feedthrough" || c === "feedthru") directions[name] = "INOUT";
      if (p.use === "power") power.push(name);
      if (p.use === "ground") ground.push(name);
    }
    const macro = layoutToLefMacro(cell, { pdk: this.pdk, cellClass: "BLOCK", pinDirections: directions, powerNets: power, groundNets: ground, symmetry: [] });
    const useOf: Record<string, LefUse> = { power: "POWER", ground: "GROUND", clock: "CLOCK", analog: "ANALOG", signal: "SIGNAL", digital: "SIGNAL" };
    for (const pin of macro.pins) {
      delete pin.shape;
      const p = ports.get(pin.name);
      if (p?.use && useOf[p.use]) pin.use = useOf[p.use];
      if (p?.class === "tristate") pin.direction = "OUTPUT TRISTATE" as LefDirection;
      if (p?.class === "feedthrough" || p?.class === "feedthru") pin.direction = "FEEDTHRU" as LefDirection;
    }
    macro.pins.sort((a, b) => (ports.get(a.name)?.index ?? 1e9) - (ports.get(b.name)?.index ?? 1e9));
    if (opts.hide) {
      // The whole cell is an obstruction on every layer it draws on, cut back around its pins by the layer's spacing.
      const bb = cell.bbox;
      // As Magic does, only layers with geometry that is not a pin are obstructed.
      const pinOn = (r: Box & { layer: LayerName }) => cell.pins.some((p) => p.layer === r.layer && r.x1 >= p.x1 && r.y1 >= p.y1 && r.x2 <= p.x2 && r.y2 <= p.y2);
      const used = new Set<LayerName>(cell.shapes.filter((x) => LAYER[x.layer]?.kind === "metal" && x.role !== "keepout" && !pinOn(x)).map((x) => x.layer));
      const obs: typeof macro.obs = [];
      for (const l of used) {
        let free: Box[] = [bb];
        const space = cell.rules.minSpacing[l] ?? 0;
        for (const p of cell.pins.filter((q) => q.layer === l)) {
          const hole = { x1: p.x1 - space, y1: p.y1 - space, x2: p.x2 + space, y2: p.y2 + space };
          free = free.flatMap((f) => (overlaps(f, hole) ? subtract(f, hole) : [f]));
        }
        for (const f of free) if (f.x2 > f.x1 && f.y2 > f.y1) obs.push({ layer: lefName(this.pdk, l), x1: um(f.x1 - bb.x1), y1: um(f.y1 - bb.y1), x2: um(f.x2 - bb.x1), y2: um(f.y2 - bb.y1) });
      }
      macro.obs = obs;
    }
    return formatLef([macro]);
  }

  /** A Magic .mag file of the cell (paint, labels, ports, fixed box); throws when it draws on a layer the file cannot carry here. */
  mag(): string {
    const cell = this.cell;
    const tech = magicTechName(this.pdk) ?? this.pdk.id;
    const g = this.grid;
    const bad = new Set<string>();
    const byType = new Map<string, Box[]>();
    for (const s of cell.shapes) {
      if (s.layer === "BOUNDARY" || s.role === "keepout" || s.role === "pin") continue;
      const t = magTypeName(this.pdk, s.layer);
      if (!t || s.points?.length) {
        bad.add(LAYER[s.layer].label);
        continue;
      }
      (byType.get(t) ?? byType.set(t, []).get(t)!).push(s);
    }
    if (cell.refs?.length || cell.devices.length) bad.add(cell.devices.length ? "devices" : "placed cells");
    if (bad.size) throw new TclError(`A .mag file here holds metal, local interconnect, poly and well paint only, and ${cell.name} also has ${[...bad].join(", ")}. Write it as GDS instead (gds write ${cell.name}.gds) and read that into Magic with gds read.`);
    // Magic writes lambda (twice the grid) when every coordinate is on it, else half-lambda with "magscale 1 2".
    const coords: number[] = [];
    for (const s of cell.shapes) coords.push(s.x1, s.y1, s.x2, s.y2);
    for (const p of cell.pins) coords.push(p.x1, p.y1, p.x2, p.y2);
    for (const l of cell.labels) coords.push(l.x, l.y);
    for (const b of [this.fixed.get(cell.name)].filter((x): x is Box => !!x)) coords.push(b.x1, b.y1, b.x2, b.y2);
    const unit = coords.every((v) => v % (2 * g) === 0) ? 2 * g : g;
    const q = (v: number) => {
      if (v % unit) throw new TclError(`A coordinate (${v} nm) is off the ${g} nm grid a .mag file is written on. Snap the box to the grid (snap internal), then save again.`);
      return v / unit;
    };
    const L = ["magic", `tech ${tech}`, ...(unit === g ? ["magscale 1 2"] : []), `timestamp ${this.opts.timestamp ?? 0}`];
    for (const [t, boxes] of [...byType].sort(([a], [b]) => a.localeCompare(b))) {
      L.push(`<< ${t} >>`);
      for (const b of boxes.sort((x, y) => x.y1 - y.y1 || x.x1 - y.x1)) L.push(`rect ${q(b.x1)} ${q(b.y1)} ${q(b.x2)} ${q(b.y2)}`);
    }
    const ports = this.portsOf(cell);
    const labels: string[] = [];
    const pinned = new Set<string>();
    const sorted = [...cell.pins].sort((a, b) => (ports.get(a.name)?.index ?? 1e9) - (ports.get(b.name)?.index ?? 1e9));
    for (const p of sorted) {
      const t = magTypeName(this.pdk, p.layer);
      if (!t) continue;
      const info = ports.get(p.name);
      const size = this.labelSizes.get(labelKey(cell.name, p.name, p.layer)) ?? Math.min(p.x2 - p.x1, p.y2 - p.y1);
      labels.push(`flabel ${t} ${this.stickyLabels.has(labelKey(cell.name, p.name, p.layer)) ? "s " : ""}${q(p.x1)} ${q(p.y1)} ${q(p.x2)} ${q(p.y2)} 0 FreeSans ${Math.max(1, Math.round((size / unit) * 8))} 0 0 0 ${p.name}`);
      // Magic writes the use and the class together, "default" for the one not set, and skips a port line with one alone.
      const use = info?.use ?? "default", cls = info?.class ?? "default";
      labels.push(`port ${info?.index ?? cell.ports.indexOf(p.name)} ${info?.connections ?? "nsew"}${use !== "default" || cls !== "default" ? ` ${use} ${cls}` : ""}`);
      pinned.add(`${p.name}|${p.layer}`);
    }
    for (const l of cell.labels) {
      const t = magTypeName(this.pdk, l.layer);
      if (!t || pinned.has(`${l.text}|${l.layer}`)) continue;
      labels.push(`rlabel ${t} ${q(l.x)} ${q(l.y)} ${q(l.x)} ${q(l.y)} 0 ${l.text}`);
    }
    if (labels.length) L.push("<< labels >>", ...labels);
    const fixed = this.fixed.get(cell.name);
    const props = this.props.get(cell.name);
    if (fixed || props?.size) {
      L.push("<< properties >>");
      if (fixed) L.push(`string FIXED_BBOX ${q(fixed.x1)} ${q(fixed.y1)} ${q(fixed.x2)} ${q(fixed.y2)}`);
      for (const [k, v] of props ?? []) if (k !== "FIXED_BBOX") L.push(`string ${k} ${v}`);
    }
    L.push("<< end >>", "");
    return L.join("\n");
  }
}

const labelKey = (cell: string, text: string, layer: LayerName) => `${cell}|${text}|${layer}`;

function lefName(pdk: Pdk, l: LayerName): string {
  return pdk.layout?.layers?.[l]?.name ?? l.toLowerCase();
}

/** Adds Magic's commands (and `magic::` aliases) to an interpreter, working on `s`. */
export function addMagicCommands(t: Tcl, s: MagicSession) {
  const reg = (name: string, fn: (a: string[]) => string) => {
    t.register(name, (a) => fn(a));
    t.register(`magic::${name}`, (a) => fn(a));
  };
  const note = (msg: string) => t.puts(msg, "stdout");
  const warn = (msg: string) => t.puts(msg, "stderr");

  reg("box", (a) => {
    const sub = a[1];
    if (a.length === 1) {
      const b = s.needBox();
      return formatList([b.x1, b.y1, b.x2, b.y2].map((v) => String(um(v))));
    }
    if (a.length === 5 && !Object.prototype.hasOwnProperty.call(DIRS, sub) && sub !== "size" && sub !== "move" && sub !== "grow" && sub !== "shrink") {
      const [x1, y1, x2, y2] = a.slice(1).map((v) => s.length(v));
      s.box = { x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2) };
      return "";
    }
    switch (sub) {
      case "values": {
        const b = s.needBox();
        return formatList([b.x1, b.y1, b.x2, b.y2].map((v) => s.show(v)));
      }
      case "width": case "height": {
        const b = s.needBox();
        if (a.length === 2) return s.show(sub === "width" ? b.x2 - b.x1 : b.y2 - b.y1);
        const v = s.length(a[2]);
        s.box = sub === "width" ? { ...b, x2: b.x1 + v } : { ...b, y2: b.y1 + v };
        return "";
      }
      case "size": {
        const b = s.needBox();
        if (a.length === 2) return formatList([s.show(b.x2 - b.x1), s.show(b.y2 - b.y1)]);
        if (a.length !== 4) throw wrongArgs("box size width height");
        s.box = { ...b, x2: b.x1 + s.length(a[2]), y2: b.y1 + s.length(a[3]) };
        return "";
      }
      case "position": {
        const b = s.needBox();
        if (a.length === 2) return formatList([s.show(b.x1), s.show(b.y1)]);
        if (a.length !== 4) throw wrongArgs("box position llx lly");
        const x = s.length(a[2]), y = s.length(a[3]);
        s.box = { x1: x, y1: y, x2: x + b.x2 - b.x1, y2: y + b.y2 - b.y1 };
        return "";
      }
      case "move": case "grow": case "shrink": {
        const b = s.needBox();
        if (a.length !== 4) throw wrongArgs(`box ${sub} direction distance`);
        const d = s.length(a[3]);
        const dir = a[2].toLowerCase();
        if (sub === "move") {
          const v = DIRS[dir];
          if (!v) throw new TclError(`"${a[2]}" is not a direction. Use n, s, e or w.`);
          s.box = { x1: b.x1 + v[0] * d, y1: b.y1 + v[1] * d, x2: b.x2 + v[0] * d, y2: b.y2 + v[1] * d };
        } else {
          const k = sub === "grow" ? d : -d;
          const all = dir === "c" || dir === "center";
          const v = DIRS[dir];
          if (!all && !v) throw new TclError(`"${a[2]}" is not a direction. Use n, s, e, w or c.`);
          s.box = {
            x1: b.x1 - (all || (v && v[0] < 0) ? k : 0), x2: b.x2 + (all || (v && v[0] > 0) ? k : 0),
            y1: b.y1 - (all || (v && v[1] < 0) ? k : 0), y2: b.y2 + (all || (v && v[1] > 0) ? k : 0),
          };
          if (s.box.x2 < s.box.x1 || s.box.y2 < s.box.y1) throw new TclError("The box would turn inside out. Shrink it by less.");
        }
        return "";
      }
    }
    throw new TclError(`box takes llx lly urx ury, or width, height, size, position, move, grow, shrink or values (got "${a.slice(1).join(" ")}").`);
  });

  reg("paint", (a) => {
    if (a.length !== 2) throw wrongArgs("paint layer[,layer...]");
    const b = s.needBox();
    const layers = [...new Set(a[1].split(",").filter(Boolean).flatMap((n) => s.layerOf(n).layers))];
    if (b.x2 <= b.x1 || b.y2 <= b.y1) {
      warn(`paint ${a[1]}: the box has no area (${um(b.x2 - b.x1)} x ${um(b.y2 - b.y1)} µm), so nothing was painted. Give it a size with box width / box height.`);
      return "";
    }
    s.paint(layers, b);
    return "";
  });

  reg("erase", (a) => {
    const b = s.needBox();
    if (a[1] === "labels") {
      const keep = s.cell.labels.filter((l) => !(l.x >= b.x1 && l.x <= b.x2 && l.y >= b.y1 && l.y <= b.y2));
      s.commit({ ...s.cell, labels: keep });
      return "";
    }
    const layers = a.length > 1 && a[1] !== "*" && a[1] !== "$" ? [...new Set(a[1].split(",").flatMap((n) => s.layerOf(n).layers))] : null;
    s.erase(layers, b);
    return "";
  });

  reg("label", (a) => {
    if (a.length < 2) throw wrongArgs("label text [font [size [rotation [offsetx offsety]]]] [direction] [layer]");
    const b = s.needBox();
    const text = a[1];
    let layer: LayerName | null = null;
    let font: string | null = null;
    let size: number | null = null;
    const rest = a.slice(2);
    for (let k = 0; k < rest.length; k++) {
      const w = rest[k];
      const last = k === rest.length - 1;
      if (last && (w.startsWith("-") || (!/^[+-]?[\d.]/.test(w) && !DIRS[w.toLowerCase()] && !["c", "center", "ne", "nw", "se", "sw"].includes(w.toLowerCase()) && (font !== null || k > 0 || s.layers.has(w.toLowerCase()) || isLayer(w))))) {
        const l = s.layerOf(w).layers;
        layer = l.find((x) => LAYER[x].kind === "metal" || LAYER[x].kind === "poly" || LAYER[x].kind === "diff") ?? l[0];
        continue;
      }
      if (/^[+-]?[\d.]/.test(w)) {
        if (size === null) size = s.length(w);
        continue;
      }
      if (DIRS[w.toLowerCase()] || ["c", "center", "ne", "nw", "se", "sw"].includes(w.toLowerCase())) continue;
      if (font === null) font = w;
    }
    if (!layer) {
      // As Magic does: the topmost layer drawn under the box.
      const under = s.cell.shapes.filter((x) => x.layer !== "BOUNDARY" && x.x1 <= b.x2 && x.x2 >= b.x1 && x.y1 <= b.y2 && x.y2 >= b.y1 && ["metal", "poly", "diff"].includes(LAYER[x.layer].kind));
      const order: LayerName[] = ["TOPMETAL2", "TOPMETAL1", "MET5", "MET4", "MET3", "MET2", "MET1", "POLY", "DIFF"];
      layer = order.find((l) => under.some((x) => x.layer === l)) ?? null;
      if (!layer) throw new TclError(`label ${text}: nothing is drawn under the box to label. Paint the metal first, or name the layer (label ${text} ${[...s.layers.keys()].find((k) => /^met\d/.test(k)) ?? "met1"}).`);
    }
    const x = Math.round((b.x1 + b.x2) / 2), y = Math.round((b.y1 + b.y2) / 2);
    try {
      s.commit(addLabel(s.cell, { text, layer, x, y }));
    } catch (e) {
      throw new TclError((e as Error).message);
    }
    s.labelBoxes.set(labelKey(s.cell.name, text, layer), { ...b });
    if (size !== null) s.labelSizes.set(labelKey(s.cell.name, text, layer), size);
    return "";
  });

  /** The port the command acts on: named, numbered, the one under the box, else the last one made. */
  const portTarget = (sel?: string): string => {
    const ports = s.portsOf();
    if (sel !== undefined) {
      if (ports.has(sel)) return sel;
      const byIndex = [...ports].find(([, p]) => String(p.index) === sel);
      if (byIndex) return byIndex[0];
      throw new TclError(`There is no port "${sel}" in ${s.cell.name}. Ports: ${[...ports.keys()].join(", ") || "none"}.`);
    }
    const b = s.box;
    if (b) {
      const under = s.cell.pins.filter((p) => ports.has(p.name) && p.x1 <= b.x2 && p.x2 >= b.x1 && p.y1 <= b.y2 && p.y2 >= b.y1);
      const exact = under.find((p) => p.x1 === b.x1 && p.y1 === b.y1 && p.x2 === b.x2 && p.y2 === b.y2);
      if (exact) return exact.name;
      if (s.lastPort && under.some((p) => p.name === s.lastPort)) return s.lastPort;
      if (under.length) return under[under.length - 1].name;
    }
    if (s.lastPort && ports.has(s.lastPort)) return s.lastPort;
    throw new TclError("There is no port under the box. Put the box on a port's label (or make one with label ... then port make), then run the command again.");
  };

  reg("port", (a) => {
    const options = ["make", "makeall", "remove", "use", "class", "connections", "index", "name", "first", "next", "last", "exists", "equivalent", "shape"];
    let k = 1, sel: string | undefined;
    if (a[k] !== undefined && !options.includes(a[k])) sel = a[k++];
    const op = a[k++] ?? "name";
    const ports = s.portsOf();
    switch (op) {
      case "make": {
        const b = s.needBox();
        // The label under the box: the last one put there.
        const cands = s.cell.labels.map((l, i) => ({ l, i })).filter(({ l }) => l.x >= b.x1 && l.x <= b.x2 && l.y >= b.y1 && l.y <= b.y2);
        const pick = cands[cands.length - 1];
        if (!pick) throw new TclError("port make: there is no label under the box. Add one first (label <name> <font> <size> <layer>), then port make.");
        const { l } = pick;
        const rect = s.labelBoxes.get(labelKey(s.cell.name, l.text, l.layer)) ?? b;
        if (rect.x2 <= rect.x1 || rect.y2 <= rect.y1) throw new TclError(`port make: the label ${l.text} is a point. Draw the box over the metal the port covers, label it again, then port make.`);
        if (ports.has(l.text) && s.cell.pins.some((p) => p.name === l.text && p.layer === l.layer && p.x1 === rect.x1 && p.y1 === rect.y1 && p.x2 === rect.x2 && p.y2 === rect.y2)) {
          s.lastPort = l.text;
          return "";
        }
        let next: LayoutCell;
        try {
          next = addPin(s.cell, { name: l.text, layer: l.layer, ...rect });
        } catch (e) {
          throw new TclError((e as Error).message);
        }
        s.commit(next);
        const index = a[k] && /^\d+$/.test(a[k]) ? Number(a[k]) : Math.max(-1, ...[...ports.values()].map((p) => p.index)) + 1;
        if (!ports.has(l.text)) ports.set(l.text, { index });
        s.lastPort = l.text;
        return "";
      }
      case "remove": {
        const name = portTarget(sel);
        s.commit({ ...s.cell, pins: s.cell.pins.filter((p) => p.name !== name), ports: s.cell.ports.filter((p) => p !== name) });
        ports.delete(name);
        return "";
      }
      case "use": case "class": case "connections": case "index": case "name": case "equivalent": case "shape": {
        const name = portTarget(sel);
        const p = ports.get(name)!;
        const v = a[k];
        if (op === "name") return name;
        if (op === "use") {
          if (v === undefined) return p.use ?? "default";
          if (!PORT_USES.includes(v)) throw new TclError(`"${v}" is not a port use. Use one of: ${PORT_USES.join(", ")}.`);
          p.use = v;
        } else if (op === "class") {
          if (v === undefined) return p.class ?? "default";
          if (!PORT_CLASSES.includes(v)) throw new TclError(`"${v}" is not a port class. Use one of: ${PORT_CLASSES.join(", ")}.`);
          p.class = v;
        } else if (op === "connections") {
          if (v === undefined) return p.connections ?? "nsew";
          const dirs = a.slice(k).join("").toLowerCase();
          if (!/^[nsew]+$/.test(dirs)) throw new TclError(`port connections takes n, s, e and w (got "${a.slice(k).join(" ")}").`);
          p.connections = ["n", "s", "e", "w"].filter((d) => dirs.includes(d)).join("");
        } else if (op === "index") {
          if (v === undefined) return String(p.index);
          if (!/^\d+$/.test(v)) throw new TclError(`port index takes a whole number (got "${v}").`);
          p.index = Number(v);
        }
        return "";
      }
      case "first": case "last": {
        const idx = [...ports.values()].map((p) => p.index);
        return idx.length ? String(op === "first" ? Math.min(...idx) : Math.max(...idx)) : "-1";
      }
      case "next": {
        const cur = Number(a[k] ?? 0);
        const after = [...ports.values()].map((p) => p.index).filter((i) => i > cur).sort((x, y) => x - y);
        return String(after[0] ?? -1);
      }
      case "exists":
        try {
          portTarget(sel);
          return "1";
        } catch {
          return "0";
        }
      case "makeall":
        throw new TclError("port makeall is not supported here. Make each port with port make on its label.");
    }
    throw new TclError(`port takes make, remove, use, class, connections, index, name, first, next, last or exists (got "${op}").`);
  });

  reg("cellname", (a) => {
    const sub = a[1];
    if (sub === "rename") {
      if (a.length !== 4) throw wrongArgs("cellname rename oldname newname");
      s.rename(a[2], a[3]);
      return "";
    }
    if (sub === "list") return formatList([...s.cells.keys()]);
    if (sub === "self" || sub === undefined) return s.cell.name;
    throw new TclError(`cellname takes rename, list or self (got "${sub}").`);
  });

  reg("load", (a) => {
    if (a.length < 2) throw wrongArgs("load cellname");
    const name = a[1].replace(/\.mag$/, "").replace(/^.*\//, "");
    const isNew = !s.cells.has(name) && !s.opts.loadCell?.(name);
    s.load(name);
    if (isNew) note(`Creating new cell ${name}`);
    return "";
  });
  reg("edit", () => "");

  reg("def", (a) => {
    if (a[1] !== "read") throw new TclError(`def takes read <file> here (got "${a.slice(1).join(" ")}").`);
    if (!a[2]) throw wrongArgs("def read filename");
    const file = /\.def$/i.test(a[2]) || t.fs.exists(a[2]) ? a[2] : `${a[2]}.def`;
    if (!t.fs.exists(file)) throw new TclError(`There is no file ${file} in ${t.fs.cwd}. Put the DEF there (Tiny Tapeout's template is tt_analog_1x2.def), then run the script again.`);
    const msg = s.defRead(t.fs.readText(file));
    if (msg) warn(msg);
    return "";
  });

  reg("gds", (a) => {
    const sub = a[1];
    if (sub === "write") {
      const file = a[2] ? (/\.(gds|gds2|gdsii)$/i.test(a[2]) ? a[2] : `${a[2]}.gds`) : `${s.cell.name}.gds`;
      t.fs.write(file, exportGds(s.cell, { pdk: s.pdk }));
      s.written.push({ path: file, kind: "gds", cell: s.cell.name });
      note(`Wrote ${file} (cell ${s.cell.name})`);
      return "";
    }
    if (sub === "read") {
      if (!a[2]) throw wrongArgs("gds read filename");
      const file = t.fs.exists(a[2]) ? a[2] : `${a[2]}.gds`;
      if (!t.fs.readBytes) throw new TclError("gds read needs file access. Run the script from the command line.");
      let cell: LayoutCell;
      try {
        cell = gdsToLayout(t.fs.readBytes(file), s.pdk);
      } catch (e) {
        throw new TclError(`${file}: ${(e as Error).message}. Check that it is a GDS file for ${s.pdk.manifest.name}.`);
      }
      s.cells.set(cell.name, cell);
      // Read from the GDS: its own BOUNDARY stands, not the editor's nor an earlier fixed box.
      s.editorCells.delete(cell.name);
      s.fixed.delete(cell.name);
      s.cell = cell;
      s.commit(cell);
      return "";
    }
    // Reader and writer options (gds flatten, gds readonly, ...) change nothing here.
    return "";
  });

  reg("lef", (a) => {
    if (a[1] !== "write") {
      if (a[1] === "read") throw new TclError("lef read is not supported here. Read the layout with gds read or def read.");
      return "";
    }
    let file: string | undefined;
    let hide = false;
    for (const w of a.slice(2)) {
      if (w === "-hide") hide = true;
      else if (w.startsWith("-")) continue;
      else if (file === undefined) file = w;
    }
    const path = file ? (/\.lef$/i.test(file) ? file : `${file}.lef`) : `${s.cell.name}.lef`;
    t.fs.write(path, s.lef({ hide }));
    s.written.push({ path, kind: "lef", cell: s.cell.name });
    note(`Wrote ${path} (cell ${s.cell.name})`);
    return "";
  });

  const save = (target?: string) => {
    // Saving under another name renames the cell, as in Magic: only once the file can be written,
    // so a save refused leaves the cell as it was.
    s.mag();
    if (target) {
      const name = target.replace(/\.mag$/, "").replace(/^.*\//, "");
      if (name !== s.cell.name) s.rename(s.cell.name, name);
    }
    const path = target ? (target.endsWith(".mag") ? target : `${target}.mag`) : `${s.cell.name}.mag`;
    t.fs.write(path, s.mag());
    s.saved.add(s.cell.name);
    s.written.push({ path, kind: "mag", cell: s.cell.name });
    if (!magicTechName(s.pdk)) warn(`${path}: ${s.pdk.manifest.name} names no Magic tech, so the file says "tech ${s.pdk.id}". Change that line to your Magic tech's name before opening it in Magic.`);
    note(`Wrote ${path} (cell ${s.cell.name})`);
  };
  reg("save", (a) => {
    save(a[1]);
    return "";
  });
  reg("writeall", () => {
    save();
    return "";
  });

  reg("property", (a) => {
    const props = s.props.get(s.cell.name) ?? new Map<string, string>();
    s.props.set(s.cell.name, props);
    if (a.length === 1) return formatList([...props].flat());
    const key = a[1];
    if (a.length === 2) {
      if (key === "FIXED_BBOX") {
        const f = s.fixed.get(s.cell.name);
        return f ? formatList([f.x1, f.y1, f.x2, f.y2].map((v) => String(v / s.grid))) : "";
      }
      return props.get(key) ?? "";
    }
    if (key === "FIXED_BBOX") {
      const v = parseList(a[2]).map(Number);
      if (v.length !== 4 || v.some((x) => !Number.isFinite(x))) throw new TclError("property FIXED_BBOX takes four numbers in internal units: llx lly urx ury.");
      const [x1, y1, x2, y2] = v.map((x) => Math.round(x * s.grid));
      s.fixed.set(s.cell.name, { x1, y1, x2, y2 });
      s.commit(s.cell);
      return "";
    }
    props.set(key, a[2]);
    return "";
  });

  reg("select", (a) => {
    const sub = a[1] ?? "area";
    if (sub === "clear") {
      s.selection = [];
      return "";
    }
    if (sub === "area" || sub === "box" || DIRS[sub] === undefined) {
      const b = s.needBox();
      const want = a[2] ? new Set(a[2].split(",").flatMap((n) => s.layerOf(n).layers)) : a[1] && sub !== "area" && sub !== "box" ? new Set(a[1].split(",").flatMap((n) => s.layerOf(n).layers)) : null;
      s.selection = s.cell.shapes.filter((x) => x.layer !== "BOUNDARY" && (!want || want.has(x.layer)) && overlaps(x, b)).map((x) => x.id);
      return String(s.selection.length);
    }
    return "";
  });
  reg("delete", () => {
    const gone = new Set(s.selection);
    s.commit({ ...s.cell, shapes: s.cell.shapes.filter((x) => !gone.has(x.id)) });
    s.selection = [];
    return "";
  });

  reg("drc", (a) => {
    const sub = a[1] ?? "check";
    if (["on", "off", "catchup", "style", "euclidean", "status", "halo", "printrules", "rulestats", "help"].includes(sub)) return "";
    const found = runDrc(s.cell);
    if (sub === "check") {
      note(`DRC: ${found.length ? `${found.length} violation${found.length > 1 ? "s" : ""}` : "clean"}`);
      return "";
    }
    if (sub === "count") {
      note(`Total DRC errors found: ${found.length}`);
      return String(found.length);
    }
    if (sub === "why" || sub === "listall") {
      const b = s.box;
      const here = b && sub === "why" ? found.filter((v) => overlaps(v.bbox, { x1: b.x1 - 1, y1: b.y1 - 1, x2: b.x2 + 1, y2: b.y2 + 1 })) : found;
      for (const v of here.slice(0, 50)) note(`${v.message} ${v.fix}`);
      return formatList(here.map((v) => formatList([v.message, formatList([v.bbox.x1, v.bbox.y1, v.bbox.x2, v.bbox.y2].map((x) => String(um(x))))])));
    }
    throw new TclError(`drc takes check, count, why or listall here (got "${sub}").`);
  });

  reg("snap", (a) => {
    if (a.length === 1) return s.units;
    const u = a[1] === "grid" ? "user" : a[1];
    if (!["lambda", "internal", "user", "microns"].includes(u)) throw new TclError(`snap takes internal, lambda or user (got "${a[1]}").`);
    s.units = u as MagicUnits;
    return "";
  });
  reg("units", (a) => {
    if (a.length === 1) return s.units;
    const u = a[1] === "default" ? "lambda" : a[1] === "um" ? "microns" : a[1];
    if (!["lambda", "internal", "user", "microns"].includes(u)) throw new TclError(`units takes microns, lambda, internal or default (got "${a[1]}").`);
    s.units = u as MagicUnits;
    return "";
  });

  reg("tech", (a) => {
    if (a[1] === "lambda") return formatList([String(s.lambdaNm / s.grid), "1"]);
    return magicTechName(s.pdk) ?? s.pdk.id;
  });
  reg("quit", () => Tcl.exit(0));

  // Display commands do nothing without a window.
  for (const n of ["view", "zoom", "see", "expand", "unexpand", "findbox", "grid", "updatedisplay", "crashbackups", "redraw", "scalegrid", "getcell", "select_top", "closewindow", "openwindow", "wire", "macro", "addpath", "path"]) reg(n, () => "");
}

export interface MagicRun {
  ok: boolean;
  /** The cell being edited when the script ended. */
  cell: LayoutCell;
  /** Every cell the script touched, by name. */
  cells: Record<string, LayoutCell>;
  output: { text: string; stream: "stdout" | "stderr" }[];
  written: MagicWrite[];
  /** The port properties set, per cell and port. */
  ports: Record<string, Record<string, MagicPort>>;
  error?: { message: string; line?: number; errorInfo: string };
  result?: string;
  /** Whether the script changed any cell (the app applies the run as an undo step only then). */
  changed: boolean;
}

/**
 * Runs a Tcl script with Magic's layout commands. Never throws for a script error: the run
 * reports it with its line, and keeps what was done before it.
 */
export function runMagicScript(src: string, opts: MagicOptions & { fs?: TclHost["fs"]; file?: string; out?: (text: string, stream: "stdout" | "stderr") => void; maxSteps?: number }): MagicRun {
  const output: MagicRun["output"] = [];
  let pending = "";
  let pendingStream: "stdout" | "stderr" = "stdout";
  const flushPending = () => {
    if (!pending) return;
    output.push({ text: pending, stream: pendingStream });
    opts.out?.(pending, pendingStream);
    pending = "";
  };
  const interp = new Tcl({
    ...(opts.fs ? { fs: opts.fs } : {}),
    ...(opts.maxSteps ? { maxSteps: opts.maxSteps } : {}),
    out: (text, stream, newline) => {
      if (pending && stream !== pendingStream) flushPending();
      if (!newline) {
        pendingStream = stream;
        pending += text;
        return;
      }
      const line = pending + text;
      pending = "";
      output.push({ text: line, stream });
      opts.out?.(line, stream);
    },
  });
  const session = new MagicSession(opts);
  addMagicCommands(interp, session);
  const r = interp.run(src, opts.file ? { file: opts.file } : {});
  flushPending();
  const ports: MagicRun["ports"] = {};
  for (const [c, m] of session.ports) ports[c] = Object.fromEntries([...m].map(([k, v]) => [k, { ...v }]));
  return {
    ok: r.ok,
    cell: session.cell,
    cells: Object.fromEntries(session.cells),
    output,
    written: session.written,
    ports,
    changed: session.edits > 0,
    ...(r.ok ? { result: r.result } : { error: { message: r.error, ...(r.line !== undefined ? { line: r.line } : {}), errorInfo: r.errorInfo } }),
  };
}

/** A filesystem held in memory (the app's console; tests): paths relative to "/". */
export function memoryFs(files: Record<string, string | Uint8Array> = {}): Required<Pick<NonNullable<TclHost["fs"]>, "cwd" | "readText" | "readBytes" | "write" | "mkdir" | "exists" | "isDirectory">> & { files: Map<string, string | Uint8Array>; dirs: Set<string> } {
  const norm = (p: string) => {
    const parts: string[] = [];
    for (const x of p.replace(/\\/g, "/").split("/")) {
      if (!x || x === ".") continue;
      if (x === "..") parts.pop();
      else parts.push(x);
    }
    return parts.join("/");
  };
  const map = new Map<string, string | Uint8Array>(Object.entries(files).map(([k, v]) => [norm(k), v]));
  const dirs = new Set<string>([""]);
  const parent = (p: string) => p.split("/").slice(0, -1).join("/");
  for (const k of map.keys()) {
    const parts = k.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return {
    cwd: "/",
    files: map,
    dirs,
    readText(p) {
      const v = map.get(norm(p));
      if (v === undefined) throw new TclError(`couldn't read file "${p}": no such file or directory`);
      return typeof v === "string" ? v : new TextDecoder().decode(v);
    },
    readBytes(p) {
      const v = map.get(norm(p));
      if (v === undefined) throw new TclError(`couldn't read file "${p}": no such file or directory`);
      return typeof v === "string" ? new TextEncoder().encode(v) : v;
    },
    write(p, data) {
      const n = norm(p);
      if (!dirs.has(parent(n))) throw new TclError(`couldn't open "${p}": no such file or directory. Make the folder first (file mkdir ${parent(n)}).`);
      map.set(n, data);
    },
    mkdir(p) {
      const parts = norm(p).split("/");
      for (let k = 1; k <= parts.length; k++) dirs.add(parts.slice(0, k).join("/"));
    },
    exists(p) {
      const n = norm(p);
      return map.has(n) || dirs.has(n);
    },
    isDirectory(p) {
      return dirs.has(norm(p));
    },
  };
}

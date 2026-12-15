// Place and route (digital-pnr.ts): the Yosys JSON reader, the floorplan with its I/O pins and
// tracks, and the rule-based power grid (rails, straps, via stacks, taps and end caps).
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: integer nm, every sort broken by name.

import type { PdkStdCellConfig, PdkStdCellRouteLayer } from "./pdk.ts";
import { METAL_STACK, dieSizeProblem, type Box, type LayerName } from "./layout-types.ts";
import { allowedOrientations, tieCellPort, type RowOrientation, type StdCellLibrary } from "./digital-stdcell.ts";
import type { StaNetlist, StaPort } from "./digital-sta.ts";
import { cmp, cutsBetween, metalIndex, r6 } from "./digital-util.ts";
import {
  prep,
  master,
  layerLabel,
  signalPins,
  bufferPins,
  sourceOfRole,
  cloneDesign,
  routeLayersUpTo,
  viaDef,
  type PnrInstance,
  type PnrRow,
  type PnrTrack,
  type PnrSide,
  type PnrIoPin,
  type PnrShape,
  type PnrViaDef,
  type PnrViaInstance,
  type PnrDesign,
  type PnrContext,
  type Ctx,
} from "./digital-pnr-types.ts";

// =====================================================================================
// Yosys JSON netlist
// =====================================================================================

type YosysBit = number | string;
export interface YosysJson {
  creator?: string;
  modules: Record<
    string,
    {
      attributes?: Record<string, unknown>;
      ports?: Record<string, { direction: string; bits: YosysBit[]; offset?: number; upto?: number }>;
      cells?: Record<string, { type: string; hide_name?: number; connections: Record<string, YosysBit[]>; port_directions?: Record<string, string> }>;
      netnames?: Record<string, { bits: YosysBit[]; hide_name?: number }>;
    }
  >;
}

const clean = (n: string) => (n.startsWith("\\") ? n.slice(1) : n);
const isTop = (v: unknown) => v === 1 || v === "1" || (typeof v === "string" && /^0*1$/.test(v));

/**
 * The top module of a Yosys `write_json` netlist as a timing netlist on the package's cells. Each
 * bit gets its best name (a port's, else the shortest visible net name). Constant bits are driven
 * by one tie cell each (the package's `tieHiCell` / `tieLoCell`). Refuses, with what to do, cells
 * the library does not have, pins a cell does not have, x/z bits, multi-bit cell pins and inout ports.
 */
export function parseYosysJsonNetlist(json: string | YosysJson, lib: StdCellLibrary, opts: { top?: string } = {}): StaNetlist {
  let doc: YosysJson;
  try {
    doc = typeof json === "string" ? (JSON.parse(json) as YosysJson) : json;
  } catch (e) {
    throw new Error(`The Yosys netlist is not JSON (${(e as Error).message}). Write it with write_json after synthesis.`);
  }
  if (!doc || typeof doc !== "object" || !doc.modules || typeof doc.modules !== "object") throw new Error("The Yosys netlist has no modules. Write it with write_json after synth and the library mapping.");
  const names = Object.keys(doc.modules).sort(cmp);
  let top = opts.top;
  if (top === undefined) {
    const marked = names.filter((n) => isTop(doc.modules[n].attributes?.top));
    top = marked.length === 1 ? marked[0] : names.length === 1 ? names[0] : undefined;
    if (top === undefined) throw new Error(`The Yosys netlist has ${names.length} modules and none is marked top (${names.slice(0, 5).join(", ")}). Name the top module, or run hierarchy -top and flatten before write_json.`);
  }
  const mod = doc.modules[top] ?? doc.modules[`\\${top}`];
  if (!mod) throw new Error(`The Yosys netlist has no module ${top} (it has ${names.slice(0, 8).join(", ")}). Name the module synthesis made top.`);
  const masters = new Map(lib.cells.map((m) => [m.name, m]));
  const problems: string[] = [];

  // ---- bit names: ports first, then visible net names (shortest, then code order) ----
  const bitName = new Map<number, string>();
  const ports: StaPort[] = [];
  const portEntries = Object.entries(mod.ports ?? {});
  const constPorts: { port: string; value: "0" | "1" }[] = [];
  for (const [rawName, p] of portEntries) {
    const pn = clean(rawName);
    if (p.direction !== "input" && p.direction !== "output") {
      problems.push(`Port ${pn} is ${p.direction}. Bidirectional ports are outside Phase 1: split it into an input and an output in the RTL.`);
      continue;
    }
    const n = p.bits.length;
    p.bits.forEach((b, i) => {
      const idx = (p.offset ?? 0) + (p.upto ? n - 1 - i : i);
      const name = n > 1 ? `${pn}[${idx}]` : pn;
      if (typeof b === "number") {
        if (!bitName.has(b)) bitName.set(b, name);
      } else if (p.direction === "output" && (b === "0" || b === "1")) constPorts.push({ port: name, value: b });
      else problems.push(`Port ${name} is tied to "${b}". Drive every port bit from logic or a constant in the RTL.`);
      ports.push({ name, direction: p.direction as "input" | "output" });
    });
  }
  const candidates: { bit: number; name: string; rank: [number, number, string] }[] = [];
  for (const [rawName, nn] of Object.entries(mod.netnames ?? {})) {
    const nm = clean(rawName);
    const hidden = nn.hide_name === 1 || rawName.startsWith("$") ? 1 : 0;
    const n = nn.bits.length;
    nn.bits.forEach((b, i) => {
      if (typeof b !== "number") return;
      const name = n > 1 ? `${nm}[${i}]` : nm;
      candidates.push({ bit: b, name, rank: [hidden, name.length, name] });
    });
  }
  candidates.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || cmp(a.rank[2], b.rank[2]) || a.bit - b.bit);
  const used = new Set(bitName.values());
  for (const c of candidates) {
    if (bitName.has(c.bit) || used.has(c.name)) continue;
    bitName.set(c.bit, c.name);
    used.add(c.name);
  }
  const netOfBit = (b: number) => {
    let n = bitName.get(b);
    if (n === undefined) {
      n = `_n${b}`;
      for (let k = 1; used.has(n); k++) n = `_n${b}_${k}`;
      bitName.set(b, n);
      used.add(n);
    }
    return n;
  };
  // port nets
  {
    let k = 0;
    for (const [, p] of portEntries) {
      if (p.direction !== "input" && p.direction !== "output") continue;
      for (const b of p.bits) {
        const port = ports[k++];
        if (typeof b === "number") {
          const net = netOfBit(b);
          if (net !== port.name) port.net = net;
        }
      }
    }
  }

  // ---- cells ----
  const instances: StaNetlist["instances"] = [];
  const unknown: string[] = [];
  const constSinks: Record<"0" | "1", string[]> = { "0": [], "1": [] };
  const cellKeys = Object.keys(mod.cells ?? {}).sort((a, b) => cmp(clean(a), clean(b)));
  const takenInst = new Set<string>();
  for (const key of cellKeys) {
    const c = mod.cells![key];
    const name = clean(key);
    const type = clean(c.type);
    takenInst.add(name);
    const m = masters.get(type);
    if (!m) {
      unknown.push(`${type} (${name})`);
      continue;
    }
    const pins: Record<string, string> = {};
    for (const [pinRaw, bits] of Object.entries(c.connections)) {
      const pin = clean(pinRaw);
      const mp = m.pins.find((p) => p.name === pin);
      if (!mp) {
        problems.push(`${name} (${type}) connects pin ${pin}, which the library cell does not have. Re-run the mapping against this package's library.`);
        continue;
      }
      if (!mp.signal) continue;
      if (bits.length !== 1) {
        problems.push(`${name} (${type}) pin ${pin} has ${bits.length} bits. Standard-cell pins are one bit: re-run the mapping onto the library.`);
        continue;
      }
      const b = bits[0];
      if (typeof b === "number") pins[pin] = netOfBit(b);
      else if (b === "0" || b === "1") {
        if (mp.direction === "OUTPUT") continue;
        constSinks[b].push(`${name}/${pin}`);
        pins[pin] = `\u0000const${b}`;
      } else problems.push(`${name} (${type}) pin ${pin} is "${b}" (undefined). Give every input a value in the RTL, or run setundef -zero before mapping.`);
    }
    instances.push({ name, cell: type, pins });
  }
  if (unknown.length)
    problems.unshift(
      `Cells not in the library ${lib.libraryName}: ${unknown.slice(0, 10).join(", ")}${unknown.length > 10 ? ` and ${unknown.length - 10} more` : ""}. Map the design onto the package's cells (dfflibmap and abc -liberty with its Liberty file), and flatten any submodules.`,
    );
  // ---- constants: one tie cell per value ----
  for (const v of ["0", "1"] as const) {
    const sinks = constSinks[v].length + constPorts.filter((c) => c.value === v).length;
    if (!sinks) continue;
    const tie = v === "1" ? lib.config.tieHiCell : lib.config.tieLoCell;
    const m = tie ? masters.get(tie) : undefined;
    if (!m) {
      problems.push(
        `Constant ${v} reaches ${[...constSinks[v], ...constPorts.filter((c) => c.value === v).map((c) => c.port)].slice(0, 4).join(", ")}, but the package declares no ${v === "1" ? "tieHiCell" : "tieLoCell"} in its library. Run hilomap with the package's tie cells during synthesis, or declare the tie cell in layout.stdCells.`,
      );
      continue;
    }
    const outName = tieCellPort(m, v, lib.config);
    const out = outName ? signalPins(m).find((p) => p.name === outName) : undefined;
    if (!out) {
      problems.push(`The tie cell ${m.name} has no signal output${(v === "1" ? lib.config.tieHiPort : lib.config.tieLoPort) ? ` named ${v === "1" ? lib.config.tieHiPort : lib.config.tieLoPort}` : ""}. Check its LEF and layout.stdCells.${v === "1" ? "tieHiPort" : "tieLoPort"}.`);
      continue;
    }
    let net = `const${v}`;
    for (let k = 1; used.has(net); k++) net = `const${v}_${k}`;
    used.add(net);
    let inst = v === "1" ? "TIE_HI" : "TIE_LO";
    for (let k = 1; takenInst.has(inst); k++) inst = `${v === "1" ? "TIE_HI" : "TIE_LO"}_${k}`;
    takenInst.add(inst);
    for (const i of instances) for (const [p, n] of Object.entries(i.pins)) if (n === `\u0000const${v}`) i.pins[p] = net;
    for (const c of constPorts) if (c.value === v) ports.find((p) => p.name === c.port)!.net = net;
    instances.push({ name: inst, cell: m.name, pins: { [out.name]: net } });
  }
  // ---- each output port on a net of its own ----
  // Two output ports on one net (`assign a = b; assign c = b;`, constants shared by Yosys or by the
  // tie above), or an output on an input's net, would be shorted in the powered netlist: every port
  // after the first gets its own driver, a copy of the net's tie cell or a buffer.
  const tieCells = new Set([lib.config.tieHiCell, lib.config.tieLoCell].filter((c): c is string => !!c));
  const bufCell = lib.config.bufferCells.find((c) => masters.has(c));
  const inputNets = new Set(ports.filter((p) => p.direction === "input").map((p) => p.net ?? p.name));
  const claimed = new Set<string>();
  const freeInst = (base: string) => {
    let n = base;
    for (let k = 1; takenInst.has(n); k++) n = `${base}_${k}`;
    takenInst.add(n);
    return n;
  };
  const isOutputPin = (cell: string, pin: string) => masters.get(cell)?.pins.some((q) => q.name === pin && q.direction === "OUTPUT") ?? false;
  for (const p of ports) {
    if (p.direction !== "output") continue;
    const net = p.net ?? p.name;
    if (!inputNets.has(net) && !claimed.has(net)) {
      claimed.add(net);
      continue;
    }
    let own = p.name;
    for (let k = 1; used.has(own); k++) own = `${p.name}_${k}`;
    const tie = instances.find((i) => tieCells.has(i.cell) && Object.entries(i.pins).some(([pin, n]) => n === net && isOutputPin(i.cell, pin)));
    if (tie) {
      const outPin = Object.entries(tie.pins).find(([pin, n]) => n === net && isOutputPin(tie.cell, pin))![0];
      instances.push({ name: freeInst(tie.name), cell: tie.cell, pins: { [outPin]: own } });
    } else if (bufCell) {
      const bp = bufferPins(masters.get(bufCell)!);
      instances.push({ name: freeInst(`PORTBUF_${p.name.replace(/[^A-Za-z0-9_]/g, "_")}`), cell: bufCell, pins: { [bp.input]: net, [bp.output]: own } });
    } else {
      problems.push(`Port ${p.name} shares net ${net} with another port. Add a buffer cell to layout.stdCells.bufferCells.`);
      continue;
    }
    used.add(own);
    claimed.add(own);
    if (own === p.name) delete p.net;
    else p.net = own;
  }
  if (problems.length) throw new Error(problems.join("\n"));
  return { name: clean(top), ports, instances };
}

// =====================================================================================
// Floorplan
// =====================================================================================

export interface PnrPinConstraint {
  name: string;
  side: PnrSide;
  /** Along the edge from the die's lower-left corner, µm (snapped to the nearest free track). */
  offsetUm?: number;
}

export interface FloorplanOptions {
  /** A fixed die outline, µm. */
  widthUm?: number;
  heightUm?: number;
  /** Otherwise the core is sized for this share of cell area (default 0.5) ... */
  utilization?: number;
  /** ... at this height / width (default 1). */
  aspectRatio?: number;
  /** Die edge to core, µm (default: two rows, a whole number of sites). */
  marginUm?: number;
  /** The highest layer the macro may route on (default `layout.stdCells.defaultMaxRouteLayer`). */
  maxRouteLayer?: LayerName;
  /** Default `layout.stdCells.powerGrid.strapLayers`; none may be above `maxRouteLayer`. */
  powerStrapLayers?: LayerName[];
  pins?: PnrPinConstraint[];
}


/** The direction of a strap layer: its routing direction, else alternating from vertical. */
function strapDirection(cfg: PdkStdCellConfig, layers: LayerName[], l: LayerName): "H" | "V" {
  const r = cfg.routeLayers.find((x) => x.layer === l);
  if (r) return r.direction;
  return layers.indexOf(l) % 2 === 0 ? "V" : "H";
}

/** Supply / ground strap centres along one axis of the core. */
function strapCentres(lo: number, hi: number, pitch: number, width: number, g: number): { supply: number[]; ground: number[] } {
  const snapG = (v: number) => Math.round(v / g) * g;
  const supply: number[] = [], ground: number[] = [];
  const half = width / 2;
  if (pitch > 0 && hi - lo >= pitch) {
    for (let c = lo + pitch / 4; c + pitch / 2 + half <= hi; c += pitch) {
      supply.push(snapG(c));
      ground.push(snapG(c + pitch / 2));
    }
  }
  if (!supply.length && hi - lo > 3 * width) {
    supply.push(snapG(lo + (hi - lo) / 3));
    ground.push(snapG(lo + (2 * (hi - lo)) / 3));
  }
  return { supply, ground };
}

function checkLayers(ctx: Ctx, maxRouteLayer: LayerName, straps: LayerName[]) {
  if (metalIndex(maxRouteLayer) < 0) throw new Error(`maxRouteLayer ${maxRouteLayer} is not a metal layer. Name one of ${METAL_STACK.join(", ")}.`);
  const pg = ctx.cfg.powerGrid;
  if (metalIndex(pg.railLayer) > metalIndex(maxRouteLayer))
    throw new Error(`The rails are drawn on ${layerLabel(ctx.pdk, pg.railLayer)}, above the highest routing layer ${layerLabel(ctx.pdk, maxRouteLayer)}. Raise maxRouteLayer.`);
  for (const l of straps) {
    if (metalIndex(l) < 0) throw new Error(`Power strap layer ${l} is not a metal layer. Name one of ${METAL_STACK.join(", ")}.`);
    if (metalIndex(l) > metalIndex(maxRouteLayer))
      throw new Error(
        `Power strap layer ${layerLabel(ctx.pdk, l)} (${l}) is above the highest routing layer ${layerLabel(ctx.pdk, maxRouteLayer)} (${maxRouteLayer}); the shuttle or the macro's parent forbids it. Pick powerStrapLayers at or below ${maxRouteLayer}, or raise maxRouteLayer.`,
      );
  }
  if (!routeLayersUpTo(ctx.cfg, maxRouteLayer).length) throw new Error(`No routing layer of layout.stdCells.routeLayers is at or below ${maxRouteLayer}. Raise maxRouteLayer.`);
  // The rails run along the rows; only a strap across them joins one row's supply to the next.
  if (!straps.some((l) => strapDirection(ctx.cfg, straps, l) === "V")) {
    const across = powerStrapLayersUpTo(ctx.cfg, maxRouteLayer).filter((l) => !straps.includes(l));
    throw new Error(
      `${straps.length ? `The power straps on ${straps.map((l) => `${layerLabel(ctx.pdk, l)} (${l})`).join(", ")} run along the rows, parallel to the rails` : "There are no power straps"}, so nothing joins one row's supply rail to the next. ${across.length ? `Give a strap layer that runs across the rows: powerStrapLayers ${JSON.stringify([...straps, ...across])}.` : `No routing layer at or below ${maxRouteLayer} runs across the rows: raise maxRouteLayer.`}`,
    );
  }
}

/**
 * The power strap layers for a highest routing layer: the package's own at or below it, and when none
 * of those runs across the rows (vertical, the rails being horizontal), the highest vertical routing
 * layer above the rails and at or below it, so every row's rails are joined. A lower `maxRouteLayer`
 * (a shuttle that keeps the top metals) otherwise left horizontal straps that join no rows.
 */
export function powerStrapLayersUpTo(cfg: PdkStdCellConfig, maxRouteLayer: LayerName): LayerName[] {
  const keep = cfg.powerGrid.strapLayers.filter((l) => metalIndex(l) >= 0 && metalIndex(l) <= metalIndex(maxRouteLayer));
  if (keep.some((l) => strapDirection(cfg, keep, l) === "V")) return keep;
  const across = cfg.routeLayers
    .filter((r) => r.direction === "V" && metalIndex(r.layer) > metalIndex(cfg.powerGrid.railLayer) && metalIndex(r.layer) <= metalIndex(maxRouteLayer))
    .sort((a, b) => metalIndex(b.layer) - metalIndex(a.layer))[0];
  return across ? [...keep, across.layer] : keep;
}

/**
 * The core, rows, tracks and I/O pins: a fixed outline, or a core sized from the utilisation and
 * aspect ratio, snapped to whole sites and rows. Pins sit on the routing tracks of the edge's
 * layer (vertical for N/S, horizontal for E/W), clear of the power straps: the constrained ones
 * at their offsets, the rest spread evenly (inputs W, outputs E by default).
 */
export function planFloorplan(netlist: StaNetlist, context: PnrContext, opts: FloorplanOptions = {}): PnrDesign {
  const ctx = prep(context);
  const { cfg, siteW, rowH, g } = ctx;
  const maxRouteLayer = opts.maxRouteLayer ?? cfg.defaultMaxRouteLayer;
  const powerStrapLayers = [...(opts.powerStrapLayers ?? cfg.powerGrid.strapLayers)];
  checkLayers(ctx, maxRouteLayer, powerStrapLayers);
  const ups = (v: number, s: number) => Math.ceil(v / s - 1e-9) * s;
  const downs = (v: number, s: number) => Math.floor(v / s + 1e-9) * s;

  // ---- cell area ----
  let cellW = 0, widest = siteW;
  for (const inst of netlist.instances) {
    const m = master(ctx, inst.cell);
    cellW += m.width;
    widest = Math.max(widest, m.width);
  }
  // Tap cells: the periodic policy's, or the tie fillers between an end-capped row's ends.
  const tapM = (cfg.tapPolicy === "periodic" || cfg.tapPolicy === "endcap_and_filltie") && cfg.tapCell ? ctx.masters.get(cfg.tapCell) : undefined;
  const endW = cfg.tapPolicy === "endcap_and_filltie" ? (ctx.masters.get(cfg.endcapLeft ?? "")?.width ?? 0) + (ctx.masters.get(cfg.endcapRight ?? "")?.width ?? 0) : 0;
  const overhead = (width: number) => endW + (tapM && cfg.tapPitchNm ? (Math.floor(width / cfg.tapPitchNm) + 1) * tapM.width : 0);

  const marginX = opts.marginUm !== undefined ? ups(Math.round(opts.marginUm * 1000), siteW) : ups(2 * rowH, siteW);
  const marginY = opts.marginUm !== undefined ? ups(Math.round(opts.marginUm * 1000), g) : 2 * rowH;
  let coreW: number, rows: number, dieW: number, dieH: number;
  if (opts.widthUm !== undefined || opts.heightUm !== undefined) {
    if (!(opts.widthUm! > 0 && opts.heightUm! > 0)) throw new Error("A fixed outline needs both widthUm and heightUm, in µm. Give both, or neither to size the core from the utilization.");
    dieW = ups(Math.round(opts.widthUm! * 1000), g);
    dieH = ups(Math.round(opts.heightUm! * 1000), g);
    coreW = downs(dieW - 2 * marginX, siteW);
    rows = Math.floor((dieH - 2 * marginY) / rowH);
    if (coreW < widest || rows < 1) throw new Error(`The outline ${opts.widthUm} x ${opts.heightUm} µm leaves no core for one row of the widest cell (${widest / 1000} µm) inside a ${marginX / 1000} µm margin. Enlarge the outline or lower marginUm.`);
    const need = cellW + rows * overhead(coreW);
    if (need > rows * coreW) throw new Error(`The cells need ${r6(need / 1e3)} µm of row length but the outline's core holds ${r6((rows * coreW) / 1e3)} µm (utilization ${Math.round((need / (rows * coreW)) * 100)} %). Enlarge the outline or size it from a utilization.`);
  } else {
    const util = opts.utilization ?? 0.5;
    if (!(util > 0 && util <= 1)) throw new Error(`utilization ${util} is outside (0, 1]. Give the cells' share of the core, such as 0.5.`);
    const ar = opts.aspectRatio ?? 1;
    if (!(ar > 0)) throw new Error(`aspectRatio ${ar} must be above 0 (height / width).`);
    const area = (Math.max(cellW, siteW) * rowH) / util;
    const h = Math.sqrt(area * ar);
    rows = Math.max(1, Math.round(h / rowH));
    coreW = ups(area / (rows * rowH), siteW);
    coreW = ups(coreW + overhead(coreW), siteW);
    coreW = Math.max(coreW, ups(widest * 2 + endW + (tapM?.width ?? 0), siteW));
    dieW = coreW + 2 * marginX;
    dieH = rows * rowH + 2 * marginY;
  }
  // A tiny utilization or a huge outline would lay rows, straps and tracks across more than any chip.
  const dieProblem = dieSizeProblem(dieW, dieH);
  if (dieProblem) throw new Error(`${dieProblem.replace(/:.*$/, "")}: raise the utilization, or give a smaller outline or margin.`);
  const core: Box = { x1: marginX, y1: marginY, x2: marginX + coreW, y2: marginY + rows * rowH };
  const die: Box = { x1: 0, y1: 0, x2: dieW, y2: dieH };
  const rowList: PnrRow[] = [];
  for (let i = 0; i < rows; i++) rowList.push({ name: `ROW_${i}`, index: i, x: core.x1, y: core.y1 + i * rowH, sites: coreW / siteW, orientation: i % 2 === 0 ? "N" : "FS" });

  // ---- tracks ----
  const layers = routeLayersUpTo(cfg, maxRouteLayer);
  const tracks: PnrTrack[] = layers.map((l) => {
    const start = l.offset ?? l.pitch / 2;
    const span = l.direction === "H" ? dieH : dieW;
    return { layer: l.layer, direction: l.direction, start, count: start <= span ? Math.floor((span - start) / l.pitch) + 1 : 0, step: l.pitch, width: l.width };
  });

  // ---- straps (where the pins must not go) ----
  const keepX: [number, number][] = [], keepY: [number, number][] = [];
  for (const l of powerStrapLayers) {
    const dir = strapDirection(cfg, powerStrapLayers, l);
    const c = dir === "V" ? strapCentres(core.x1, core.x2, cfg.powerGrid.strapPitch, cfg.powerGrid.strapWidth, g) : strapCentres(core.y1, core.y2, cfg.powerGrid.strapPitch, cfg.powerGrid.strapWidth, g);
    for (const v of [...c.supply, ...c.ground]) (dir === "V" ? keepX : keepY).push([v - cfg.powerGrid.strapWidth / 2, v + cfg.powerGrid.strapWidth / 2]);
  }

  // ---- I/O pins ----
  const hLayer = layers.find((l) => l.direction === "H");
  const vLayer = layers.find((l) => l.direction === "V");
  const signal = netlist.ports.filter((p) => p.use !== "power" && p.use !== "ground");
  const byName = new Map(signal.map((p) => [p.name, p]));
  const constraint = new Map<string, PnrPinConstraint>();
  for (const c of opts.pins ?? []) {
    if (!byName.has(c.name)) throw new Error(`Pin constraint names ${c.name}, which is not a signal port of ${netlist.name}. Name one of ${signal.slice(0, 6).map((p) => p.name).join(", ")}.`);
    if (!["N", "S", "E", "W"].includes(c.side)) throw new Error(`Pin ${c.name}: side ${c.side} is not N, S, E or W.`);
    constraint.set(c.name, c);
  }
  const sideOf = (p: StaPort): PnrSide => constraint.get(p.name)?.side ?? (p.direction === "input" ? "W" : "E");
  const candidatesFor = (side: PnrSide): { l: PdkStdCellRouteLayer; at: number[] } | null => {
    const l = side === "E" || side === "W" ? hLayer : vLayer;
    if (!l) return null;
    const start = l.offset ?? l.pitch / 2;
    const [lo, hi] = side === "E" || side === "W" ? [core.y1, core.y2] : [core.x1, core.x2];
    const keep = side === "E" || side === "W" ? keepY : keepX;
    const at: number[] = [];
    for (let k = Math.ceil((lo + l.pitch - start) / l.pitch); start + k * l.pitch <= hi - l.pitch; k++) {
      const t = start + k * l.pitch;
      if (keep.some(([a, b]) => t + l.width / 2 + l.pitch > a && t - l.width / 2 - l.pitch < b)) continue;
      at.push(t);
    }
    return { l, at };
  };
  const pins: PnrIoPin[] = [];
  const sides: PnrSide[] = ["W", "E", "S", "N"];
  for (const side of sides) {
    const mine = signal.filter((p) => sideOf(p) === side);
    if (!mine.length) continue;
    const cand = candidatesFor(side);
    if (!cand) throw new Error(`No ${side === "E" || side === "W" ? "horizontal" : "vertical"} routing layer at or below ${maxRouteLayer} for the pins on the ${side} edge. Add one to layout.stdCells.routeLayers or move the pins.`);
    const free = [...cand.at];
    const taken = new Map<string, number>();
    const take = (t: number) => {
      const i = free.indexOf(t);
      if (i >= 0) free.splice(Math.max(0, i - 1), i > 0 ? 3 : 2);
    };
    for (const p of mine) {
      const c = constraint.get(p.name);
      if (c?.offsetUm === undefined) continue;
      const want = Math.round(c.offsetUm * 1000);
      let best = -1;
      for (const t of free) if (best < 0 || Math.abs(t - want) < Math.abs(best - want)) best = t;
      if (best < 0) throw new Error(`No free track left on the ${side} edge for ${p.name}. Enlarge the outline or move pins to another edge.`);
      taken.set(p.name, best);
      take(best);
    }
    const rest = mine.filter((p) => !taken.has(p.name));
    if (rest.length > free.length) throw new Error(`The ${side} edge has ${free.length} free tracks for ${rest.length} pins. Enlarge the outline, or spread the pins over more edges with pin constraints.`);
    rest.forEach((p, k) => taken.set(p.name, free[Math.floor(((k + 0.5) * free.length) / rest.length)]));
    const l = cand.l;
    const hw = Math.floor(l.width / 2 / g) * g;
    const minArea = ctx.rules.minArea[l.layer] ?? 0;
    const len = Math.max(2 * l.width, l.pitch, ups(minArea / l.width, g));
    for (const p of mine) {
      const t = taken.get(p.name)!;
      let box: Box;
      if (side === "W") box = { x1: 0, x2: len, y1: t - hw, y2: t - hw + l.width };
      else if (side === "E") box = { x1: dieW - len, x2: dieW, y1: t - hw, y2: t - hw + l.width };
      else if (side === "S") box = { y1: 0, y2: len, x1: t - hw, x2: t - hw + l.width };
      else box = { y1: dieH - len, y2: dieH, x1: t - hw, x2: t - hw + l.width };
      pins.push({ name: p.name, net: p.net ?? p.name, direction: p.direction, side, layer: l.layer, box, x: (box.x1 + box.x2) / 2, y: (box.y1 + box.y2) / 2 });
    }
  }
  pins.sort((a, b) => cmp(a.name, b.name));

  const instances: PnrInstance[] = netlist.instances.map((inst) => {
    const m = master(ctx, inst.cell);
    return { name: inst.name, cell: inst.cell, role: m.role, source: sourceOfRole(m.role) === "tie" ? "tie" : "logic", x: 0, y: 0, orientation: "N", row: -1, placed: false, fixed: false };
  });
  return {
    name: netlist.name,
    netlist,
    floorplan: { die, core, siteName: ctx.lib.site.name, siteWidth: siteW, rowHeight: rowH, rows: rowList, tracks, pins, maxRouteLayer, powerStrapLayers },
    instances,
    powerGrid: null,
    fixedRoutes: [],
    warnings: [],
  };
}


/**
 * Rails on every row boundary (ground on even boundaries, supply on odd: rows alternate N and FS),
 * straps on the strap layers at `strapPitch` / `strapWidth` (supply and ground half a pitch
 * apart), a via stack wherever a strap crosses a rail or another strap of its net, and the tap
 * policy's cells: taps every `tapPitchNm` staggered by half a pitch on odd rows (`periodic`), an
 * end cap at both ends of every row with, when the package names one (`tapCell`), a tie filler
 * at most `tapPitchNm` from the last tie between them (`endcap_and_filltie`), or nothing (`self_tapped`).
 */
export function buildPowerGrid(design: PnrDesign, context: PnrContext): PnrDesign {
  const ctx = prep(context);
  const { cfg, g, siteW } = ctx;
  const pg = cfg.powerGrid;
  const fp = design.floorplan;
  checkLayers(ctx, fp.maxRouteLayer, fp.powerStrapLayers);
  const out = cloneDesign(design);
  out.instances = out.instances.filter((i) => i.source !== "tap" && i.source !== "endcap");
  const supply = pg.vddName, ground = pg.vssName;
  const { core } = fp;
  const half = (w: number) => Math.floor(w / 2 / g) * g;

  const rails: PnrShape[] = [];
  for (let k = 0; k <= fp.rows.length; k++) {
    const y = core.y1 + k * fp.rowHeight;
    rails.push({ net: k % 2 === 0 ? ground : supply, layer: pg.railLayer, shape: "FOLLOWPIN", x1: core.x1, x2: core.x2, y1: y - half(pg.railWidth), y2: y - half(pg.railWidth) + pg.railWidth });
  }
  const straps: PnrShape[] = [];
  for (const l of fp.powerStrapLayers) {
    const dir = strapDirection(cfg, fp.powerStrapLayers, l);
    const w = pg.strapWidth;
    if (dir === "V") {
      const c = strapCentres(core.x1, core.x2, pg.strapPitch, w, g);
      const ys = { y1: rails[0].y1, y2: rails[rails.length - 1].y2 };
      for (const [net, list] of [[supply, c.supply], [ground, c.ground]] as const) for (const x of list) straps.push({ net, layer: l, shape: "STRIPE", x1: x - half(w), x2: x - half(w) + w, ...ys });
    } else {
      const c = strapCentres(core.y1, core.y2, pg.strapPitch, w, g);
      for (const [net, list] of [[supply, c.supply], [ground, c.ground]] as const) for (const y of list) straps.push({ net, layer: l, shape: "STRIPE", y1: y - half(w), y2: y - half(w) + w, x1: core.x1, x2: core.x2 });
    }
  }
  straps.sort((a, b) => metalIndex(a.layer) - metalIndex(b.layer) || a.x1 - b.x1 || a.y1 - b.y1 || cmp(a.net, b.net));

  // ---- vias where a strap crosses a rail or a strap of its net on another layer ----
  const defs = new Map<string, PnrViaDef>();
  const vias: PnrViaInstance[] = [];
  const stack = (net: string, a: PnrShape, b: PnrShape) => {
    const x1 = Math.max(a.x1, b.x1), x2 = Math.min(a.x2, b.x2), y1 = Math.max(a.y1, b.y1), y2 = Math.min(a.y2, b.y2);
    if (x2 <= x1 || y2 <= y1) return;
    const [lo, hi] = metalIndex(a.layer) < metalIndex(b.layer) ? [a.layer, b.layer] : [b.layer, a.layer];
    const w = x2 - x1, h = y2 - y1;
    const cx = x1 + half(w), cy = y1 + half(h);
    for (const lvl of cutsBetween(lo, hi)) {
      const d = viaDef(ctx, lvl.lower, lvl.cut, lvl.upper, w, h);
      if (!defs.has(d.name)) defs.set(d.name, d);
      vias.push({ net, via: d.name, lower: lvl.lower, x: cx, y: cy });
    }
  };
  const hasVerticalStrap = fp.powerStrapLayers.some((l) => strapDirection(cfg, fp.powerStrapLayers, l) === "V");
  for (const s of straps) {
    if (s.layer === pg.railLayer) continue;
    const isH = strapDirection(cfg, fp.powerStrapLayers, s.layer) === "H";
    if (isH && hasVerticalStrap) continue;
    for (const r of rails) {
      if (r.net !== s.net) continue;
      if (!isH) {
        stack(s.net, r, s);
      } else {
        // Parallel horizontal strap with no vertical straps: drop discrete via pillars along the overlap instead of one full-width via bar.
        const x1 = Math.max(r.x1, s.x1), x2 = Math.min(r.x2, s.x2), y1 = Math.max(r.y1, s.y1), y2 = Math.min(r.y2, s.y2);
        if (x2 <= x1 || y2 <= y1) continue;
        const w = Math.min(pg.strapWidth, x2 - x1);
        const step = Math.max(pg.strapPitch, w * 2);
        for (let px = x1 + half(w); px + w - half(w) <= x2; px += step) {
          stack(s.net, r, { ...s, x1: px - half(w), x2: px - half(w) + w });
        }
      }
    }
  }
  for (let i = 0; i < straps.length; i++)
    for (let j = i + 1; j < straps.length; j++) if (straps[i].net === straps[j].net && straps[i].layer !== straps[j].layer) stack(straps[i].net, straps[i], straps[j]);
  vias.sort((a, b) => a.x - b.x || a.y - b.y || metalIndex(a.lower) - metalIndex(b.lower) || cmp(a.net, b.net));

  // ---- taps and end caps ----
  const fixedCell = (name: string, cell: string, row: PnrRow, x: number) => {
    const m = master(ctx, cell);
    const ok = allowedOrientations(m);
    const o: RowOrientation = ok.includes(row.orientation) ? row.orientation : "N";
    out.instances.push({ name, cell, role: m.role, source: m.role === "endcap" ? "endcap" : "tap", x, y: row.y, orientation: o, row: row.index, placed: true, fixed: true });
  };
  if (cfg.tapPolicy === "periodic") {
    if (!cfg.tapCell || !cfg.tapPitchNm) throw new Error("The tap policy is periodic but layout.stdCells has no tapCell or tapPitchNm. Give both in the package's pdk.json.");
    const m = master(ctx, cfg.tapCell);
    const pitch = Math.max(siteW, Math.floor(cfg.tapPitchNm / siteW) * siteW);
    for (const row of fp.rows) {
      const off = row.index % 2 === 0 ? 0 : Math.floor(pitch / 2 / siteW) * siteW;
      let k = 0;
      for (let x = core.x1 + off; x + m.width <= core.x2; x += pitch) fixedCell(`TAP_${row.index}_${k++}`, m.name, row, x);
      // the row's far end stays within half a pitch of a tap
      const last = core.x1 + off + (k - 1) * pitch;
      if (k > 0 && core.x2 - (last + m.width) > pitch / 2 && core.x2 - m.width > last + m.width) fixedCell(`TAP_${row.index}_${k++}`, m.name, row, core.x2 - m.width);
    }
  } else if (cfg.tapPolicy === "endcap_and_filltie") {
    if (!cfg.endcapLeft || !cfg.endcapRight) throw new Error("The tap policy is endcap_and_filltie but layout.stdCells has no endcapLeft or endcapRight. Name both cells in the package's pdk.json.");
    const l = master(ctx, cfg.endcapLeft), r = master(ctx, cfg.endcapRight);
    // A tie filler (`tapCell`) at most `tapPitchNm` from the last tie, an end cap counting as one, staggered by half a pitch on odd rows.
    const t = cfg.tapCell ? master(ctx, cfg.tapCell) : undefined;
    if (t && !cfg.tapPitchNm) throw new Error("The tap policy is endcap_and_filltie with a tie filler (tapCell) but layout.stdCells has no tapPitchNm. Give the largest distance between ties in the package's pdk.json.");
    const pitch = t ? Math.max(siteW, Math.floor(cfg.tapPitchNm! / siteW) * siteW) : 0;
    for (const row of fp.rows) {
      fixedCell(`ENDCAP_L_${row.index}`, l.name, row, core.x1);
      fixedCell(`ENDCAP_R_${row.index}`, r.name, row, core.x2 - r.width);
      if (!t) continue;
      const lo = core.x1 + l.width, hi = core.x2 - r.width;
      let next = lo + (row.index % 2 === 0 ? pitch : Math.floor(pitch / 2 / siteW) * siteW) - t.width, last = lo, k = 0;
      while (hi - last > pitch && next + t.width <= hi) {
        fixedCell(`TAP_${row.index}_${k++}`, t.name, row, next);
        last = next + t.width;
        next += pitch;
      }
    }
  }
  out.powerGrid = { supply, ground, rails, straps, vias, viaDefs: [...defs.values()].sort((a, b) => cmp(a.name, b.name)) };
  return out;
}


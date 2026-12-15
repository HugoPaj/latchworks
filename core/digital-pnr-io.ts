// Place and route (digital-pnr.ts): DEF 5.8 out, routed DEF in, the powered CDL and structural Verilog.
//
// Pure: no Node or DOM imports, no PDK names. Deterministic: integer nm, every sort broken by name.

import type { Pdk } from "./pdk.ts";
import { CUT_LINKS, type LayerName } from "./layout-types.ts";
import { lefLayerMap } from "./digital-stdcell.ts";
import type { StaNetlist, StaPort } from "./digital-sta.ts";
import { cmp } from "./digital-util.ts";
import {
  prep,
  master,
  layerLabel,
  viaDef,
  type PnrViaDef,
  type PnrDesign,
  type PnrContext,
} from "./digital-pnr-types.ts";

// =====================================================================================
// DEF out
// =====================================================================================

const defName = (s: string) => s.replace(/\s/g, "_");

/**
 * DEF 5.8 of the design: die, rows, tracks, the power grid's via definitions, every placed
 * instance (taps and end caps FIXED), the I/O pins, the supply and ground as SPECIALNETS (rails
 * FOLLOWPIN, straps STRIPE, the via stacks) and every signal net, the clock tree's with its
 * `+ FIXED` trunks and branches. Sorted by name throughout: the same design gives the same bytes.
 */
export function emitDef(design: PnrDesign, context: PnrContext): string {
  const ctx = prep(context);
  const L = (l: LayerName) => layerLabel(ctx.pdk, l);
  const fp = design.floorplan;
  const o: string[] = [];
  o.push("VERSION 5.8 ;", 'DIVIDERCHAR "/" ;', 'BUSBITCHARS "[]" ;', `DESIGN ${defName(design.name)} ;`, "UNITS DISTANCE MICRONS 1000 ;", "");
  o.push(`DIEAREA ( ${fp.die.x1} ${fp.die.y1} ) ( ${fp.die.x2} ${fp.die.y2} ) ;`, "");
  for (const r of fp.rows) o.push(`ROW ${r.name} ${fp.siteName} ${r.x} ${r.y} ${r.orientation} DO ${r.sites} BY 1 STEP ${fp.siteWidth} 0 ;`);
  o.push("");
  for (const t of fp.tracks) o.push(`TRACKS ${t.direction === "H" ? "Y" : "X"} ${t.start} DO ${t.count} STEP ${t.step} LAYER ${L(t.layer)} ;`);
  o.push("");
  const viaDefs = new Map<string, PnrViaDef>();
  for (const d of design.powerGrid?.viaDefs ?? []) viaDefs.set(d.name, d);
  for (const r of design.fixedRoutes)
    for (const v of r.vias)
      if (!viaDefs.has(v.via)) {
        const m = /^pnr_([A-Z0-9]+)_(\d+)x(\d+)$/.exec(v.via);
        const link = m ? CUT_LINKS.find(([c]) => c === m[1]) : undefined;
        if (m && link) viaDefs.set(v.via, viaDef(ctx, link[1][0], link[0], link[1][1], Number(m[2]), Number(m[3])));
      }
  const vds = [...viaDefs.values()].sort((a, b) => cmp(a.name, b.name));
  if (vds.length) {
    o.push(`VIAS ${vds.length} ;`);
    for (const d of vds) {
      o.push(`- ${d.name}`);
      const order = [d.lower, d.cut, d.upper];
      const rects = [...d.rects].sort((a, b) => order.indexOf(a.layer) - order.indexOf(b.layer) || a.x1 - b.x1 || a.y1 - b.y1);
      rects.forEach((r, k) => o.push(`  + RECT ${L(r.layer)} ( ${r.x1} ${r.y1} ) ( ${r.x2} ${r.y2} )${k === rects.length - 1 ? " ;" : ""}`));
    }
    o.push("END VIAS", "");
  }
  const insts = [...design.instances].sort((a, b) => cmp(a.name, b.name));
  o.push(`COMPONENTS ${insts.length} ;`);
  for (const i of insts) o.push(`- ${defName(i.name)} ${i.cell} + ${i.placed ? `${i.fixed ? "FIXED" : "PLACED"} ( ${i.x} ${i.y} ) ${i.orientation}` : "UNPLACED"} ;`);
  o.push("END COMPONENTS", "");
  const pins = [...fp.pins].sort((a, b) => cmp(a.name, b.name));
  const pg = design.powerGrid;
  o.push(`PINS ${pins.length + (pg ? 2 : 0)} ;`);
  for (const p of pins) {
    const w = p.box.x2 - p.box.x1, h = p.box.y2 - p.box.y1;
    o.push(`- ${defName(p.name)} + NET ${defName(p.net)} + DIRECTION ${p.direction === "input" ? "INPUT" : "OUTPUT"} + USE SIGNAL`);
    o.push(`  + PORT + LAYER ${L(p.layer)} ( 0 0 ) ( ${w} ${h} ) + FIXED ( ${p.box.x1} ${p.box.y1} ) N ;`);
  }
  if (pg) {
    o.push(`- ${defName(pg.supply)} + NET ${defName(pg.supply)} + SPECIAL + DIRECTION INOUT + USE POWER ;`);
    o.push(`- ${defName(pg.ground)} + NET ${defName(pg.ground)} + SPECIAL + DIRECTION INOUT + USE GROUND ;`);
  }
  o.push("END PINS", "");
  if (pg) {
    const cfg = ctx.cfg.powerGrid;
    o.push("SPECIALNETS 2 ;");
    for (const [net, use, pinsOf] of [
      [pg.supply, "POWER", [cfg.vddName, cfg.bulkVddName]],
      [pg.ground, "GROUND", [cfg.vssName, cfg.bulkVssName]],
    ] as const) {
      const conns = [...new Set(pinsOf.filter((x): x is string => !!x))].map((x) => `( * ${x} )`).join(" ");
      o.push(`- ${defName(net)} ( PIN ${defName(net)} ) ${conns} + USE ${use}`);
      const parts: string[] = [];
      for (const r of pg.rails.filter((s) => s.net === net)) {
        const y = (r.y1 + r.y2) / 2;
        parts.push(`${L(r.layer)} ${r.y2 - r.y1} + SHAPE FOLLOWPIN ( ${r.x1} ${y} ) ( ${r.x2} * )`);
      }
      for (const s of pg.straps.filter((q) => q.net === net)) {
        const vertical = s.y2 - s.y1 > s.x2 - s.x1;
        if (vertical) parts.push(`${L(s.layer)} ${s.x2 - s.x1} + SHAPE STRIPE ( ${(s.x1 + s.x2) / 2} ${s.y1} ) ( * ${s.y2} )`);
        else parts.push(`${L(s.layer)} ${s.y2 - s.y1} + SHAPE STRIPE ( ${s.x1} ${(s.y1 + s.y2) / 2} ) ( ${s.x2} * )`);
      }
      for (const v of pg.vias.filter((q) => q.net === net)) parts.push(`${L(v.lower)} 0 + SHAPE STRIPE ( ${v.x} ${v.y} ) ${v.via}`);
      parts.forEach((p, k) => o.push(`  ${k === 0 ? "+ ROUTED" : "NEW"} ${p}`));
      o.push("  ;");
    }
    o.push("END SPECIALNETS", "");
  }
  // ---- signal nets ----
  const conns = new Map<string, string[]>();
  const at = (n: string) => {
    let l = conns.get(n);
    if (!l) conns.set(n, (l = []));
    return l;
  };
  for (const p of design.netlist.ports) if (p.use !== "power" && p.use !== "ground") at(p.net ?? p.name).push(`( PIN ${defName(p.name)} )`);
  const sortedInsts = [...design.netlist.instances].sort((a, b) => cmp(a.name, b.name));
  for (const i of sortedInsts) for (const pin of Object.keys(i.pins).sort(cmp)) at(i.pins[pin]).push(`( ${defName(i.name)} ${pin} )`);
  for (const i of design.instances.filter((x) => x.pins).sort((a, b) => cmp(a.name, b.name))) for (const pin of Object.keys(i.pins!).sort(cmp)) at(i.pins![pin]).push(`( ${defName(i.name)} ${pin} )`);
  const routes = new Map(design.fixedRoutes.map((r) => [r.net, r]));
  const clockNets = new Set(design.clockTree?.nets ?? []);
  const netNames = [...conns.keys()].sort(cmp);
  o.push(`NETS ${netNames.length} ;`);
  for (const n of netNames) {
    o.push(`- ${defName(n)} ${conns.get(n)!.join(" ")}${clockNets.has(n) ? " + USE CLOCK" : ""}`);
    const r = routes.get(n);
    if (r && (r.segments.length || r.vias.length)) {
      const parts = [
        ...r.segments.map((s) => `${L(s.layer)} ( ${s.x1} ${s.y1} ) ( ${s.x2 === s.x1 ? "*" : s.x2} ${s.y2 === s.y1 ? "*" : s.y2} )`),
        ...r.vias.map((v) => `${L(v.lower)} ( ${v.x} ${v.y} ) ${v.via}`),
      ];
      parts.forEach((p, k) => o.push(`  ${k === 0 ? "+ FIXED" : "NEW"} ${p}`));
    }
    o.push("  ;");
  }
  o.push("END NETS", "", "END DESIGN", "");
  return o.join("\n");
}

// =====================================================================================
// DEF in: routed nets
// =====================================================================================

export interface RoutedWire {
  status: "ROUTED" | "FIXED" | "COVER" | "NOSHIELD";
  /** The DEF's layer name and, when a package was given, the layout layer. */
  layer: string;
  layerName?: LayerName;
  /** nm */
  segments: { x1: number; y1: number; x2: number; y2: number }[];
  vias: { name: string; x: number; y: number }[];
}

export interface RoutedNet {
  name: string;
  use?: string;
  pins: { instance: string; pin: string }[];
  wires: RoutedWire[];
}

/**
 * The NETS section of a routed DEF (any router's): each net's connections and its `+ ROUTED`,
 * `+ FIXED`, `+ COVER` and `+ NOSHIELD` wiring, as wire segments (points joined in order, `*` for
 * a repeated coordinate) and vias, in nm (`UNITS DISTANCE MICRONS`). Layer names are mapped onto
 * the package's layers when one is given.
 */
export function parseDefRoutes(text: string, opts: { pdk?: Pick<Pdk, "layout"> } = {}): RoutedNet[] {
  const toks = text.replace(/#[^\n]*/g, " ").split(/\s+/).filter(Boolean);
  const map = opts.pdk ? lefLayerMap(opts.pdk) : {};
  let dbu = 1000;
  for (let i = 0; i + 3 < toks.length; i++)
    if (toks[i] === "UNITS" && toks[i + 1] === "DISTANCE" && toks[i + 2] === "MICRONS") {
      dbu = Number(toks[i + 3]);
      break;
    }
  if (!(dbu > 0)) throw new Error("The DEF's UNITS DISTANCE MICRONS is not a positive number. Check the file's header.");
  const nm = (v: string) => Math.round((Number(v) * 1000) / dbu);
  let i = toks.findIndex((t, k) => t === "NETS" && toks[k - 1] !== "END" && toks[k - 1] !== "SPECIAL");
  if (i < 0) return [];
  while (i < toks.length && toks[i] !== ";") i++;
  i++;
  const nets: RoutedNet[] = [];
  while (i < toks.length && !(toks[i] === "END" && toks[i + 1] === "NETS")) {
    if (toks[i] !== "-") {
      i++;
      continue;
    }
    const net: RoutedNet = { name: toks[i + 1], pins: [], wires: [] };
    i += 2;
    while (toks[i] === "(") {
      const a = toks[i + 1], b = toks[i + 2];
      if (a === "PIN") net.pins.push({ instance: "PIN", pin: b });
      else net.pins.push({ instance: a, pin: b });
      i += 3;
      while (toks[i] !== ")" && i < toks.length) i++;
      i++;
    }
    let status: RoutedWire["status"] | null = null;
    while (i < toks.length && toks[i] !== ";") {
      const t = toks[i];
      if (t === "+") {
        const k = toks[i + 1];
        if (k === "ROUTED" || k === "FIXED" || k === "COVER" || k === "NOSHIELD") {
          status = k;
          i += 2;
          i = readWire(toks, i, status, net, map, nm);
          continue;
        }
        if (k === "USE") {
          net.use = toks[i + 2];
          i += 3;
          continue;
        }
        status = null;
        i += 2;
        continue;
      }
      if (t === "NEW" && status) {
        i = readWire(toks, i + 1, status, net, map, nm);
        continue;
      }
      i++;
    }
    i++;
    nets.push(net);
  }
  return nets;
}

function readWire(toks: string[], i: number, status: RoutedWire["status"], net: RoutedNet, map: Record<string, LayerName>, nm: (v: string) => number): number {
  const layer = toks[i++];
  const w: RoutedWire = { status, layer, ...(map[layer.toLowerCase()] ? { layerName: map[layer.toLowerCase()] } : {}), segments: [], vias: [] };
  let px: number | null = null, py: number | null = null;
  for (;;) {
    const t = toks[i];
    if (t === undefined || t === ";" || t === "+" || t === "NEW") break;
    if (t === "TAPER") {
      i++;
      continue;
    }
    if (t === "TAPERRULE" || t === "STYLE" || t === "MASK") {
      i += 2;
      continue;
    }
    if (t === "VIRTUAL") {
      i += 4;
      continue;
    }
    if (t === "RECT") {
      i += 6;
      continue;
    }
    if (t === "(") {
      const xs = toks[i + 1], ys = toks[i + 2];
      const x: number = xs === "*" ? (px ?? 0) : nm(xs);
      const y: number = ys === "*" ? (py ?? 0) : nm(ys);
      i += 3;
      while (toks[i] !== ")" && i < toks.length) i++;
      i++;
      if (px !== null && py !== null && (x !== px || y !== py)) w.segments.push({ x1: Math.min(px, x), y1: Math.min(py, y), x2: Math.max(px, x), y2: Math.max(py, y) });
      px = x;
      py = y;
      continue;
    }
    // a via name (optionally followed by an orientation)
    w.vias.push({ name: t, x: px ?? 0, y: py ?? 0 });
    i++;
    if (["N", "S", "E", "W", "FN", "FS", "FE", "FW"].includes(toks[i])) i++;
  }
  net.wires.push(w);
  return i;
}

// =====================================================================================
// Powered CDL
// =====================================================================================

/** `.SUBCKT` headers of a CDL / SPICE library: cell -> pins in order (`+` continuations joined). */
export function parseCdlSubcktPins(text: string): Map<string, string[]> {
  const lines = text.split(/\r?\n/);
  const joined: string[] = [];
  for (const l of lines) {
    if (/^\s*\+/.test(l) && joined.length) joined[joined.length - 1] += " " + l.replace(/^\s*\+/, "");
    else joined.push(l);
  }
  const out = new Map<string, string[]>();
  for (const l of joined) {
    const m = /^\s*\.subckt\s+(\S+)\s*(.*)$/i.exec(l);
    if (!m) continue;
    out.set(m[1], m[2].split(/\s+/).filter((t) => t && !t.includes("=")));
  }
  return out;
}

/**
 * The powered CDL of a layout that places standard cells (`refs`, the Phase 0 row qualification
 * layout): one `.SUBCKT` named as the layout with its ports, an X line per placement with the
 * nets its `nets` map gives, the pins in the library CDL's order (a pin the map leaves out gets
 * a net of its own). Placements of a cell the CDL does not define are refused, saying which.
 */
export function layoutStdCellCdl(layout: { name: string; ports: string[]; refs?: { id: string; cell: string; nets?: Record<string, string> }[] }, cdl: string): string {
  const order = parseCdlSubcktPins(cdl);
  const lines = [`* ${layout.name}: powered netlist of its standard-cell placements`, `.SUBCKT ${layout.name} ${layout.ports.join(" ")}`];
  const missing = new Set<string>();
  for (const r of [...(layout.refs ?? [])].sort((a, b) => cmp(a.id, b.id))) {
    const pins = order.get(r.cell);
    if (!pins) {
      missing.add(r.cell);
      continue;
    }
    lines.push(`X${r.id} ${pins.map((p) => r.nets?.[p] ?? `${r.id}_${p}_nc`).join(" ")} ${r.cell}`);
  }
  if (missing.size) throw new Error(`The library's CDL defines no subcircuit for ${[...missing].sort(cmp).join(", ")}. Check that the CDL and LEF are the same library version.`);
  lines.push(`.ENDS ${layout.name}`, "");
  return lines.join("\n");
}

export interface PoweredCdlOptions {
  /** The library's CDL, for each cell's pin order (else the LEF's pins in name order). */
  cdl?: string;
  /** Subcircuit name (default the design's). */
  name?: string;
}

/**
 * The placed design as one powered `.SUBCKT`: its signal ports, the supply and ground, and an X
 * line for every placed instance (logic, flops, clock, repair and hold buffers, ties, taps, end
 * caps, decaps, fillers, spacers, antenna diodes) with every pin: signals by net, the supply and
 * ground pins and the bulk pins (`bulkVddName` / `bulkVssName`) on the supply and ground.
 */
export function emitPoweredCdl(design: PnrDesign, context: PnrContext, opts: PoweredCdlOptions = {}): string {
  const ctx = prep(context);
  const pg = ctx.cfg.powerGrid;
  const supply = design.powerGrid?.supply ?? pg.vddName, ground = design.powerGrid?.ground ?? pg.vssName;
  const order = opts.cdl ? parseCdlSubcktPins(opts.cdl) : new Map<string, string[]>();
  const netOf = new Map(design.netlist.instances.map((i) => [i.name, i.pins]));
  const ports = design.netlist.ports.filter((p) => p.use !== "power" && p.use !== "ground");
  const name = opts.name ?? design.name;
  const lines: string[] = [`* ${name}: powered netlist after placement (${design.instances.length} instances)`, `.SUBCKT ${name} ${[...ports.map((p) => p.name), supply, ground].join(" ")}`];
  const problems: string[] = [];
  // a port's net is written under the port's name, so the subcircuit's pins reach it
  const alias = new Map<string, string>();
  for (const p of ports) if (p.net && p.net !== p.name && !alias.has(p.net)) alias.set(p.net, p.name);
  // CDL reads " $" as the start of a comment: a net named with a leading "$" (Yosys's hidden names) is written with "_" instead
  const used = new Set<string>([...design.netlist.instances.flatMap((i) => Object.values(i.pins)), ...design.instances.flatMap((i) => Object.values(i.pins ?? {})), ...ports.map((p) => p.name)]);
  const safe = new Map<string, string>();
  const cdlNet = (n: string): string => {
    if (!n.startsWith("$")) return n;
    let s = safe.get(n);
    if (s) return s;
    const base = `_${n.slice(1).replace(/\$/g, "_")}`;
    s = base;
    for (let k = 1; used.has(s); k++) s = `${base}_${k}`;
    used.add(s);
    safe.set(n, s);
    return s;
  };
  const shorts = ports.filter((p) => p.net && p.net !== p.name && alias.get(p.net) !== p.name);
  if (shorts.length)
    throw new Error(`Ports ${shorts.map((p) => `${p.name} (net ${p.net} of port ${alias.get(p.net!)})`).join(", ")} share a net with another port. Drive each output port from its own buffer before writing the powered netlist.`);
  for (const inst of [...design.instances].sort((a, b) => cmp(a.name, b.name))) {
    const m = master(ctx, inst.cell);
    const pins = order.get(inst.cell) ?? m.pins.map((p) => p.name);
    const conn = inst.pins ?? netOf.get(inst.name) ?? {};
    const nets = pins.map((pin) => {
      if (pin === pg.vddName || pin === pg.bulkVddName) return supply;
      if (pin === pg.vssName || pin === pg.bulkVssName) return ground;
      const mp = m.pins.find((p) => p.name === pin);
      if (!mp) {
        problems.push(`${inst.cell} has pin ${pin} in the CDL but not in the LEF. Check that the CDL and LEF are the same library version.`);
        return `${inst.name}_${pin}_nc`;
      }
      if (mp.use === "POWER") return supply;
      if (mp.use === "GROUND") return ground;
      const n = conn[pin];
      return n === undefined ? `${inst.name}_${pin}_nc` : (alias.get(n) ?? cdlNet(n));
    });
    lines.push(`X${inst.name} ${nets.join(" ")} ${inst.cell}`);
  }
  if (problems.length) throw new Error([...new Set(problems)].join("\n"));
  lines.push(`.ENDS ${name}`, "");
  return lines.join("\n");
}



const vlogId = (s: string) => (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(s) ? s : `\\${s} `);

/**
 * A structural Verilog netlist (one module, named port connections) for Yosys and the decks. Port
 * bits named `bus[i]` (how `parseYosysJsonNetlist` names a vector's bits) are written back as one
 * vector port `[hi:lo] bus` and connected by bit-select, so the ports pair with the RTL's in `equiv_make`.
 */
export function emitStructuralVerilog(netlist: StaNetlist): string {
  const ports = netlist.ports.filter((p) => p.use !== "power" && p.use !== "ground");
  const nets = new Set<string>();
  for (const i of netlist.instances) for (const n of Object.values(i.pins)) nets.add(n);
  const portNames = new Set(ports.map((p) => p.name));
  // the module's ports in order: scalars, and vectors gathered from their bits
  const decls: { name: string; direction: StaPort["direction"]; range?: [number, number] }[] = [];
  const byName = new Map<string, (typeof decls)[number]>();
  const bitRef = new Map<string, string>();
  for (const p of ports) {
    const m = /^(.+)\[(\d+)\]$/.exec(p.name);
    const base = m && !portNames.has(m[1]) ? m[1] : null;
    if (!base) {
      decls.push({ name: p.name, direction: p.direction });
      continue;
    }
    const idx = Number(m![2]);
    let d = byName.get(base);
    if (!d) {
      d = { name: base, direction: p.direction, range: [idx, idx] };
      byName.set(base, d);
      decls.push(d);
    }
    d.range = [Math.max(d.range![0], idx), Math.min(d.range![1], idx)];
    bitRef.set(p.name, `${vlogId(base)}[${idx}]`);
  }
  // Internal bits of an RTL vector (a register `mask[0]`, `mask[1]`, …) as one vector wire too:
  // `equiv_make` pairs state by name, so a register written as scalars `\mask[0]` would never
  // meet the RTL's `mask` and the induction could not prove anything that depends on it.
  // `buildYosysEquivScript` then splits both sides into one-bit wires (`splitnets`), so a vector
  // narrower than the RTL's (its top bit named after the output port it drives) still pairs bit by bit.
  const wires = new Map<string, [number, number]>();
  const taken = new Set([...nets, ...decls.map((d) => d.name)]);
  for (const n of nets) {
    if (portNames.has(n) || bitRef.has(n)) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_$]*)\[(\d+)\]$/.exec(n);
    if (!m || taken.has(m[1])) continue;
    const idx = Number(m[2]);
    const r = wires.get(m[1]);
    wires.set(m[1], r ? [Math.max(r[0], idx), Math.min(r[1], idx)] : [idx, idx]);
    bitRef.set(n, `${m[1]}[${idx}]`);
  }
  const ref = (n: string) => bitRef.get(n) ?? vlogId(n);
  const o: string[] = [`module ${vlogId(netlist.name)} (${decls.map((d) => vlogId(d.name)).join(", ")});`];
  for (const d of decls) o.push(`  ${d.direction}${d.range ? ` [${d.range[0]}:${d.range[1]}]` : ""} ${vlogId(d.name)};`);
  for (const [w, [hi, lo]] of [...wires].sort((a, b) => cmp(a[0], b[0]))) o.push(`  wire [${hi}:${lo}] ${w};`);
  for (const n of [...nets].sort(cmp)) if (!portNames.has(n) && !bitRef.has(n)) o.push(`  wire ${vlogId(n)};`);
  for (const p of ports) if (p.net && p.net !== p.name) o.push(p.direction === "output" ? `  assign ${ref(p.name)} = ${ref(p.net)};` : `  assign ${ref(p.net)} = ${ref(p.name)};`);
  for (const i of [...netlist.instances].sort((a, b) => cmp(a.name, b.name)))
    o.push(`  ${vlogId(i.cell)} ${vlogId(i.name)} (${Object.keys(i.pins).sort(cmp).map((p) => `.${p}(${ref(i.pins[p])})`).join(", ")});`);
  o.push("endmodule", "");
  return o.join("\n");
}

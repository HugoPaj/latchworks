// A cell's views apart from its schematic: where its ports come from when it has no pins drawn
// (its layout's pins, its Verilog module, its SPICE .subckt), which view a block placing it
// netlists by default when it has no schematic at all, and the starter text of a new
// behavioural or SPICE view. Pure: shared by the netlister, the symbols, the checks, the view
// configuration, the app's Browser and view editor, and the CLI.

import { parseSpiceSubckts } from "../subckt.ts";
import { parseVerilog } from "../verilog.ts";
import type { LayoutCell } from "../layout-types.ts";
import type { Cell, CellView, PinDir } from "./types.ts";

export interface CellPort {
  name: string;
  dir: PinDir;
}

/** Where a cell's ports come from. */
export type PortSource = "schematic" | "layout" | "verilog" | "spice" | "none";

export const PORT_SOURCE_LABEL: Record<PortSource, string> = {
  schematic: "schematic pins",
  layout: "layout pins",
  verilog: "Verilog module",
  spice: "SPICE .subckt",
  none: "nothing yet",
};

/** The order ports are listed in: inputs, outputs, inouts, power, then ground. */
export const PORT_ORDER: PinDir[] = ["in", "out", "inout", "power", "ground"];

const POWER = /^(v(dd|cc|pwr|dda|ddd|dpwr)|avdd|dvdd|vpb|vdd\w*|vcc\w*|pwr\w*)$/i;
const GROUND = /^(v(ss|ee|gnd|nb|ssa|ssd)|gnd\w*|agnd|dgnd|vss\w*|0)$/i;

/** A port's direction guessed from its name alone (a supply or ground name; otherwise inout). */
export function dirFromName(name: string): PinDir {
  const base = name.replace(/\[.*$/, "");
  if (GROUND.test(base)) return "ground";
  if (POWER.test(base)) return "power";
  return "inout";
}

const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0);

/** Ports in the listing order (stable within a direction). */
export const orderPorts = (ports: CellPort[]): CellPort[] => PORT_ORDER.flatMap((d) => ports.filter((p) => p.dir === d));

/** True when the cell has a drawn schematic (any part or wire). */
export const hasSchematic = (cell: Pick<Cell, "parts" | "wires">): boolean => cell.parts.length > 0 || cell.wires.length > 0;

/** True when the cell's pins come from its schematic (at least one named pin part). */
const hasSchematicPins = (cell: Pick<Cell, "parts">) => cell.parts.some((p) => p.kind === "pin" && !!p.name);

/** The view a block placing `cell` netlists when it has no schematic: a behavioural, then a SPICE, then an extracted view. */
export function defaultCellView(cell: Pick<Cell, "parts" | "wires" | "views">): CellView | undefined {
  if (hasSchematic(cell)) return undefined;
  const views = cell.views ?? [];
  return views.find((v) => v.kind === "behavioral") ?? views.find((v) => v.kind === "spice") ?? views.find((v) => v.kind === "extracted");
}

/**
 * The view a block part netlists: the one it names when the cell has it, else (no schematic
 * to fall back on) the cell's default view; undefined means the schematic.
 */
export function resolveBlockView(cell: Pick<Cell, "parts" | "wires" | "views">, viewId: string | undefined): CellView | undefined {
  const named = viewId && viewId !== "schematic" ? cell.views?.find((v) => v.id === viewId) : undefined;
  return named ?? defaultCellView(cell);
}

const geometryHashes = new WeakMap<LayoutCell, string>();

/**
 * A fingerprint of what an extraction reads from a layout: its shapes, devices and placed cells
 * (not its pins or labels, which loading may add). FNV-1a over their geometry.
 */
export function layoutGeometryHash(layout: LayoutCell): string {
  const cached = geometryHashes.get(layout);
  if (cached) return cached;
  let h = 0x811c9dc5;
  const feed = (text: string) => {
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  };
  const walk = (c: LayoutCell) => {
    for (const s of c.shapes) feed(`${s.layer} ${s.x1} ${s.y1} ${s.x2} ${s.y2}${s.points ? " " + s.points.join(" ") : ""};`);
    for (const d of c.devices) feed(`${d.id} ${d.device} ${d.w} ${d.l} ${d.fingers} ${d.m} ${d.bbox.x1} ${d.bbox.y1} ${d.bbox.x2} ${d.bbox.y2};`);
    for (const r of c.refs ?? []) feed(`${r.id} ${r.cell} ${r.x} ${r.y} ${r.rot} ${r.mirror ? 1 : 0} ${Object.entries(r.nets ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join(",")};`);
    for (const name of Object.keys(c.library ?? {}).sort()) {
      feed(`[${name}`);
      walk(c.library![name]);
      feed("]");
    }
  };
  walk(layout);
  const hash = (h >>> 0).toString(16).padStart(8, "0");
  geometryHashes.set(layout, hash);
  return hash;
}

/** An extracted view taken from another layout than the cell's present one (false when either is unknown). */
export const extractedViewStale = (cell: Pick<Cell, "layout">, view: CellView): boolean =>
  view.kind === "extracted" && !!view.layoutHash && !!cell.layout && layoutGeometryHash(cell.layout) !== view.layoutHash;

/** Ports of a Verilog module, inout kept as inout (the parser reads it as an input). */
export function verilogPorts(code: string): CellPort[] {
  const parsed = parseVerilog(code);
  const inouts = new Set<string>();
  for (const m of code.matchAll(/\binout\s+(?:(?:wire|reg|logic)\s+)?(?:\[[^\]]*\]\s*)?([A-Za-z_][\w$]*(?:\s*,\s*[A-Za-z_][\w$]*)*)/g)) {
    for (const n of m[1].split(",")) inouts.add(n.trim());
  }
  return parsed.ports.map((p) => {
    if (inouts.has(p.name)) return { name: p.name, dir: "inout" as PinDir };
    const supply = dirFromName(p.name);
    return { name: p.name, dir: supply === "inout" ? (p.dir as PinDir) : supply };
  });
}

/** CDL's `*.PININFO name:I name:O name:B` (P and G the supplies) lines of a subcircuit, before any nested one. */
function pinInfo(raw: string): Map<string, PinDir> {
  const dirs = new Map<string, PinDir>();
  const of: Record<string, PinDir> = { I: "in", O: "out", B: "inout", P: "power", G: "ground" };
  for (const line of raw.split("\n").slice(1)) {
    if (/^\s*\.subckt\b/i.test(line)) break;
    const m = /^\s*\*+\s*\.?PININFO\s+(.*)$/i.exec(line);
    if (!m) continue;
    for (const tok of m[1].trim().split(/\s+/)) {
      const at = tok.lastIndexOf(":");
      const dir = at > 0 ? of[tok.slice(at + 1).toUpperCase()] : undefined;
      if (dir) dirs.set(tok.slice(0, at).toLowerCase(), dir);
    }
  }
  return dirs;
}

/**
 * Ports of the first `.subckt` (or the one `subckt` names) in SPICE text, without `param=value`
 * tokens: each with the direction a `*.PININFO` line gives it (as CDL and the hardened macro's
 * XSPICE model write it), else guessed from its name.
 */
export function spicePorts(code: string, subckt?: string): CellPort[] {
  const list = parseSpiceSubckts(code);
  const chosen = (subckt ? list.find((s) => s.name.toLowerCase() === subckt.toLowerCase()) : undefined) ?? list[0];
  if (chosen) {
    const info = pinInfo(chosen.raw);
    return chosen.ports.filter((p) => !p.includes("=")).map((name) => ({ name, dir: info.get(name.toLowerCase()) ?? dirFromName(name) }));
  }
  // A header without its .ends yet (being typed): read the line itself.
  const line = /^\s*\.subckt\s+(.*)$/im.exec(code);
  if (!line) return [];
  const tokens = line[1].replace(/\s+[;$].*$/, "").split(/\s+/).slice(1);
  const stop = tokens.findIndex((t) => t.includes("=") || /^params?:$/i.test(t));
  return (stop < 0 ? tokens : tokens.slice(0, stop)).filter(Boolean).map((name) => ({ name, dir: dirFromName(name) }));
}

/** Unique ports from the layout's pins, sorted by name, each direction guessed from its name. */
export function layoutPorts(cell: Pick<Cell, "layout">): CellPort[] {
  const names = new Set<string>();
  for (const p of cell.layout?.pins ?? []) {
    const n = (p.name || p.net || "").trim();
    if (n) names.add(n);
  }
  return [...names].sort(natural).map((name) => ({ name, dir: dirFromName(name) }));
}

/** The view whose text the ports come from, when a schematic-less cell has one. */
function portView(cell: Pick<Cell, "views">): CellView | undefined {
  const views = cell.views ?? [];
  return views.find((v) => v.kind === "behavioral") ?? views.find((v) => v.kind === "spice") ?? views.find((v) => v.kind === "extracted");
}

/**
 * Where a cell's ports come from: its schematic's pins; with none, its layout's pins; then a
 * behavioural view's Verilog module; then a SPICE or extracted view's `.subckt`.
 */
export function portSourceOf(cell: Pick<Cell, "parts" | "layout" | "views">): PortSource {
  if (hasSchematicPins(cell)) return "schematic";
  if (cell.layout?.pins?.length) return "layout";
  const v = portView(cell);
  if (v) return v.kind === "behavioral" ? "verilog" : "spice";
  return "none";
}

/** The ports of a schematic-less (or pinless) cell from its fallback source, unordered; [] when it has none. */
export function fallbackPorts(cell: Pick<Cell, "parts" | "layout" | "views">): CellPort[] {
  const source = portSourceOf(cell);
  if (source === "layout") return layoutPorts(cell);
  if (source === "verilog" || source === "spice") {
    const v = portView(cell)!;
    try {
      return v.kind === "behavioral" ? verilogPorts(v.code) : spicePorts(v.code, v.subckt);
    } catch {
      return [];
    }
  }
  return [];
}

/** A Verilog / SPICE identifier from a cell name. */
const ident = (name: string) => (name.replace(/[^A-Za-z0-9_]/g, "_").replace(/^([^A-Za-z_])/, "_$1") || "cell").toLowerCase();

/** A starter behavioural view: a module with the cell's ports (or an input and an output) and an assignment to fill in. */
export function starterVerilog(cellName: string, ports: CellPort[]): string {
  const list = ports.length ? ports : [{ name: "a", dir: "in" as PinDir }, { name: "y", dir: "out" as PinDir }];
  const decl = list.map((p) => `  ${p.dir === "out" ? "output" : p.dir === "inout" ? "inout" : "input"} ${p.name.replace(/[^A-Za-z0-9_]/g, "_")}`);
  const outs = list.filter((p) => p.dir === "out");
  const ins = list.filter((p) => p.dir === "in");
  const body = outs.map((o) => `  assign ${o.name.replace(/[^A-Za-z0-9_]/g, "_")} = ${ins[0] ? ins[0].name.replace(/[^A-Za-z0-9_]/g, "_") : "1'b0"};`);
  return [`module ${ident(cellName)}(`, decl.join(",\n"), ");", ...body, "endmodule", ""].join("\n");
}

/** A starter SPICE view: a `.subckt` with the cell's ports (or two) and a line to replace. */
export function starterSpice(cellName: string, ports: CellPort[]): string {
  const names = (ports.length ? ports.map((p) => p.name) : ["in", "out", "vdd", "vss"]).map((n) => n.replace(/\[(\d+)\]$/, "_$1").replace(/[^A-Za-z0-9_]/g, "_"));
  return [`.subckt ${ident(cellName)} ${names.join(" ")}`, "* Describe the cell here, for example:", `R1 ${names[0]} ${names[1] ?? names[0]} 1k`, `.ends ${ident(cellName)}`, ""].join("\n");
}

/** A short tag for a view's kind ("RTL", "PEX", "SPICE"). */
export const VIEW_KIND_TAG: Record<CellView["kind"], string> = { behavioral: "RTL", extracted: "PEX", spice: "SPICE" };

/** A view's kind in words. */
export const VIEW_KIND_LABEL: Record<CellView["kind"], string> = { behavioral: "Behavioural (Verilog)", extracted: "Extracted (PEX)", spice: "SPICE (.subckt)" };

/** How a view's ports compare with the cell's: those it lacks and those it adds, by name (case-insensitive). */
export function viewPortSync(view: CellView, cellPortNames: string[]): { ports: string[]; missing: string[]; extra: string[]; error?: string } {
  let ports: string[] = [];
  try {
    ports = (view.kind === "behavioral" ? verilogPorts(view.code) : spicePorts(view.code, view.subckt)).map((p) => p.name);
  } catch (e) {
    return { ports: [], missing: cellPortNames, extra: [], error: (e as Error).message };
  }
  const norm = (s: string) => s.toLowerCase().replace(/\[(\d+)\]$/, "_$1");
  const have = new Set(ports.map(norm));
  const want = new Set(cellPortNames.map(norm));
  return { ports, missing: cellPortNames.filter((n) => !have.has(norm(n))), extra: ports.filter((n) => !want.has(norm(n))) };
}

/** A view id the cell does not use yet, from `base`. */
export function freeViewId(cell: Pick<Cell, "views">, base: string): string {
  const taken = new Set((cell.views ?? []).map((v) => v.id));
  const b = base.replace(/[^A-Za-z0-9_-]+/g, "_") || "view";
  if (!taken.has(b) && b !== "schematic") return b;
  for (let i = 2; ; i++) if (!taken.has(`${b}${i}`)) return `${b}${i}`;
}

/**
 * SPICE text with the `.subckt` line of `subckt` (else the first one) given `ports` (its name and
 * parameters kept); a `.subckt` line is added when there is none. An extracted view may define
 * models before its own subcircuit (a package inductor's), so the view's `subckt` names the line.
 */
export function rewriteSubcktPorts(code: string, cellName: string, ports: string[], subckt?: string): string {
  const names = ports.map((n) => n.replace(/\[(\d+)\]$/, "_$1").replace(/[^A-Za-z0-9_]/g, "_"));
  const lines = code.split("\n");
  const isSub = (l: string) => /^\s*\.subckt\s+/i.test(l);
  const named = subckt ? lines.findIndex((l) => isSub(l) && l.trim().split(/\s+/)[1]?.toLowerCase() === subckt.toLowerCase()) : -1;
  const at = named >= 0 ? named : lines.findIndex(isSub);
  if (at < 0) return [`.subckt ${ident(cellName)} ${names.join(" ")}`, code.trimEnd(), `.ends ${ident(cellName)}`, ""].join("\n");
  const tokens = lines[at].trim().split(/\s+/);
  const params = tokens.slice(2).filter((t, i, all) => t.includes("=") || /^params?:$/i.test(t) || all.slice(0, i).some((x) => x.includes("=") || /^params?:$/i.test(x)));
  lines[at] = [tokens[0], tokens[1] ?? ident(cellName), ...names, ...params].join(" ");
  return lines.join("\n");
}

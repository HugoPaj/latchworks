// A hardened digital macro placed in an analog layout (docs/digital-foundry-flow.md, M2). The
// parent keeps the macro's placement abstract (`MacroPlacementAbstract`: outline, pins and
// obstructions from its LEF, the N-well halo); this module makes the library cell that stands for
// it, a fixed cell like a foundry device: its outline, a keep-out on every layer the macro draws
// (the N-well's grown by the halo, the metals' by their spacing, opened where an edge pin leaves)
// and its pins as conductors. Its geometry is the macro's own GDS, written record for record at
// export (`LayoutFoundry.macro`, the bytes handed over as `macroGdsFile`), and the foundry LVS
// decks compare it at transistor level against its powered CDL (`macroCdlFile`).
//
// `hookUpMacro` gives a placed macro its access in the parent: a stub out of each edge pin past the
// keep-out, and a strap one metal above each pin inside the outline (the supply straps) run out past
// the outline on the side facing what the net connects to, each ending in a via stack down to the
// routing metal with a terminal there, so the ratsnest and the assisted router (`routeOpenNets`)
// reach the macro without entering it.
//
// Pure; nothing here names a PDK.

import { macroSignoffStatus, type MacroIsolatedGround, type MacroPlacementAbstract, type MacroPrecheck, type MacroSignoffRecord } from "./digital-macro.ts";
import { lefLayerMap } from "./digital-stdcell.ts";
import type { Pdk } from "./pdk.ts";
import { deriveRules, LAYER, METAL_STACK, newShapeId, type Box, type DrcRules, type LayerName, type LayoutCell, type LayoutFoundry, type LayoutPin, type LayoutRect, type LayoutRef, type LayoutTerminal } from "./layout-types.ts";
import { flattenLayout, refBoxOf, refPoint } from "./layout-spatial.ts";
import { cutBetween, pushViaStack } from "./layout-via-stack.ts";
import { withUpdatedBounds } from "./layout-instance.ts";
import { layoutCoreOrSelf } from "./layout-core.ts";

/** Where a placed macro's GDS is handed to the exporter (`provideFoundryGds`): the project's `macros/<cell>/<cell>.gds`. */
export const macroGdsFile = (cell: string) => `macros/${cell}/${cell}.gds`;
/** Where its powered CDL is handed over, for the foundry LVS decks. */
export const macroCdlFile = (cell: string) => `macros/${cell}/${cell}.cdl`;

/** The macros a layout places (anywhere in its hierarchy), each once. */
export function placedMacros(layout: LayoutCell): LayoutFoundry[] {
  const seen = new Map<string, LayoutFoundry>();
  const walk = (c: LayoutCell, depth: number) => {
    if (c.foundry?.macro) seen.set(c.foundry.structure, c.foundry);
    if (depth < 32) for (const child of Object.values(c.library ?? {})) walk(child, depth + 1);
  };
  walk(layout, 0);
  return [...seen.values()];
}

const ceilTo = (v: number, g: number) => Math.ceil(v / g - 1e-9) * g;
const grid = (rules: DrcRules) => (rules.grid && rules.grid > 0 ? rules.grid : 5);
const metalIndex = (l: LayerName) => METAL_STACK.indexOf(l);

/** The clearance a macro's keep-out keeps on a layer: the layer's spacing (wide metal's where the package has one). */
function clearanceOn(rules: DrcRules, layer: LayerName): number {
  const ws = Math.max(0, ...(rules.wideSpacing ?? []).filter((r) => r.layer === layer).map((r) => r.value));
  return ceilTo(Math.max(rules.minSpacing[layer] ?? 0, ws), grid(rules));
}

/** Which edge of `bbox` a pin lies on, or null for a pin inside the outline. */
function edgeOf(p: Box, bbox: Box): "W" | "E" | "S" | "N" | null {
  if (p.x1 <= bbox.x1) return "W";
  if (p.x2 >= bbox.x2) return "E";
  if (p.y1 <= bbox.y1) return "S";
  if (p.y2 >= bbox.y2) return "N";
  return null;
}

/**
 * The library cell of a hardened macro: named after its GDS structure, with the outline, a keep-out
 * per layer and its pins. Throws, saying what to do, when the LEF names a layer the package does not
 * map or the macro reaches the package's top metal (nothing could reach its pins from above).
 */
export function macroLayoutCell(pdk: Pdk, a: MacroPlacementAbstract): LayoutCell {
  const rules = deriveRules(pdk);
  const map = lefLayerMap(pdk);
  const layerOf = (lef: string, what: string): LayerName => {
    const l = map[lef.toLowerCase()];
    if (!l) throw new Error(`Macro ${a.cellName}: ${what} is on LEF layer "${lef}", which the ${pdk.manifest.name} package does not map to a layout layer. Harden the macro again with this package, or fix layout.layers.<id>.name in its pdk.json.`);
    return l;
  };
  const pins: LayoutPin[] = a.pins.map((p) => ({ name: p.name, net: p.name, layer: layerOf(p.layer, `pin ${p.name}`), ...p.box }));
  const obs = a.obs.map((o) => ({ layer: layerOf(o.layer, "an obstruction"), box: o.box }));
  const stack = METAL_STACK.filter((l) => rules.minWidth[l] !== undefined);
  const top = Math.max(...[...pins.map((p) => p.layer), ...obs.map((o) => o.layer)].map(metalIndex), metalIndex(stack[0]));
  const topMetal = METAL_STACK[top];
  if (stack.indexOf(topMetal) < 0 || stack.indexOf(topMetal) >= stack.length - 1)
    throw new Error(`Macro ${a.cellName} draws up to ${LAYER[topMetal].label}, the ${pdk.manifest.name} package's top metal, so nothing can reach its pins from above. Harden it again with a lower maximum routing layer (max-layer).`);
  // Every layer the macro draws: the base layers of its standard cells, every metal and cut up to its top metal.
  const has = (l: LayerName) => rules.minWidth[l] !== undefined || !!pdk.layout?.layers?.[l];
  const base: LayerName[] = (["DIFF", "POLY", "NIMP", "PIMP", "CONT"] as LayerName[]).filter(has);
  const metals = stack.slice(0, stack.indexOf(topMetal) + 1);
  const cuts = metals.slice(1).map((m, i) => cutBetween(metals[i], m)).filter((c): c is LayerName => !!c && has(c));
  const bb = a.bbox;
  const shapes: LayoutRect[] = [];
  const keep = (layer: LayerName, b: Box) => shapes.push({ id: newShapeId("k"), layer, ...b, role: "keepout" });
  if (has("NWELL")) keep("NWELL", a.halo);
  for (const layer of [...base, ...metals, ...cuts]) {
    const c = clearanceOn(rules, layer);
    keep(layer, bb);
    if (!c) continue;
    // The ring around the outline, open where a pin on this layer leaves an edge (its stub comes in there).
    const gaps = (edge: "W" | "E" | "S" | "N") => pins.filter((p) => p.layer === layer && edgeOf(p, bb) === edge).map((p) => (edge === "W" || edge === "E" ? [p.y1, p.y2] : [p.x1, p.x2]) as [number, number]).sort((x, y) => x[0] - y[0]);
    const side = (edge: "W" | "E" | "S" | "N", from: number, to: number, box: (lo: number, hi: number) => Box) => {
      let at = from;
      for (const [lo, hi] of gaps(edge)) {
        if (lo > at) keep(layer, box(at, lo));
        at = Math.max(at, hi);
      }
      if (to > at) keep(layer, box(at, to));
    };
    side("W", bb.y1, bb.y2, (lo, hi) => ({ x1: bb.x1 - c, y1: lo, x2: bb.x1, y2: hi }));
    side("E", bb.y1, bb.y2, (lo, hi) => ({ x1: bb.x2, y1: lo, x2: bb.x2 + c, y2: hi }));
    side("S", bb.x1 - c, bb.x2 + c, (lo, hi) => ({ x1: lo, y1: bb.y1 - c, x2: hi, y2: bb.y1 }));
    side("N", bb.x1 - c, bb.x2 + c, (lo, hi) => ({ x1: lo, y1: bb.y2, x2: hi, y2: bb.y2 + c }));
  }
  for (const p of pins) shapes.push({ id: newShapeId("p"), layer: p.layer, x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2, net: p.name, role: "pin" });
  shapes.push({ id: newShapeId("b"), layer: "BOUNDARY", ...bb, role: "cell" });
  const foundry: LayoutFoundry = {
    cell: a.cellName,
    file: macroGdsFile(a.cellName),
    structure: a.structure,
    label: `${a.cellName}, hardened macro (${a.contentHash.slice(0, 12)}…)`,
    hierarchicalLvs: true,
    macro: {
      contentHash: a.contentHash,
      cdl: macroCdlFile(a.cellName),
      powerNet: a.powerNet,
      groundNet: a.groundNet,
      pinDirections: Object.fromEntries(a.pins.filter((p) => p.use !== "POWER" && p.use !== "GROUND").map((p) => [p.name, p.direction.toLowerCase() as "input" | "output" | "inout"])),
    },
  };
  return {
    name: a.structure,
    pdk: pdk.id,
    lambda: rules.lambda,
    shapes,
    labels: [],
    pins,
    devices: [],
    terminals: [],
    ports: [...new Set(pins.map((p) => p.name))],
    bbox: { ...bb },
    rules,
    notes: [],
    foundry,
    hierarchicalLvs: true,
  };
}

/** The ports of `.subckt <name>` among raw SPICE texts (continuation lines read; parameters left out), or null. */
export function rawSubcktPorts(texts: string[], name: string): string[] | null {
  for (const t of texts) {
    const lines = t.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*\.subckt\s+(\S+)(.*)$/i.exec(lines[i]);
      if (!m || m[1].toLowerCase() !== name.toLowerCase()) continue;
      let rest = m[2];
      while (i + 1 < lines.length && /^\s*\+/.test(lines[i + 1])) rest += " " + lines[++i].replace(/^\s*\+/, "");
      return rest.trim().split(/\s+/).filter((w) => w && !w.includes("=") && !/^params:$/i.test(w));
    }
  }
  return null;
}

/** A macro pin name as a SPICE port ("dac[0]" is "dac_0", as the macro's models write it). */
export const macroPortName = (name: string) => name.replace(/\[(\d+)\]/g, "_$1").replace(/[^A-Za-z0-9_]/g, "_");

/**
 * The placement nets of a macro block: each of its pins to the net the schematic connects to the
 * same-named port of the block's subcircuit (`ports`, in the order of `nets`). Ports the macro has
 * no pin for are listed in `missing`.
 */
export function macroBlockNets(cell: LayoutCell, ports: string[], nets: string[]): { nets: Record<string, string>; missing: string[] } {
  const byPort = new Map(ports.map((p, i) => [macroPortName(p).toLowerCase(), nets[i]]));
  const out: Record<string, string> = {};
  for (const name of cell.ports) {
    const n = byPort.get(macroPortName(name).toLowerCase());
    if (n !== undefined) out[name] = n;
  }
  const have = new Set(cell.ports.map((p) => macroPortName(p).toLowerCase()));
  return { nets: out, missing: ports.filter((p) => !have.has(macroPortName(p).toLowerCase())) };
}

/**
 * Which of two exits of a placed macro's strap lies nearer what `net` connects to in the parent
 * (other placements' pins on it, the parent's terminals and pins on it): true for `a`, false for
 * `b`, null when nothing else is on the net or both are as near (within a grid step).
 */
function towardNet(layout: LayoutCell, refId: string, net: string, a: { x: number; y: number }, b: { x: number; y: number }, g: number): boolean | null {
  const anchors: Box[] = [];
  for (const o of layout.refs ?? []) {
    if (o.id === refId) continue;
    const child = layout.library?.[o.cell];
    if (!child) continue;
    for (const q of child.pins) if (o.nets?.[q.net] === net) anchors.push(refBoxOf(o, q));
  }
  // Devices' terminals; not another macro's access points, nor the cell's own pins, which the hookups
  // and the composer add after: the exit is the placements' alone, so a rehook draws it the same.
  const macros = new Set((layout.refs ?? []).filter((o) => layout.library?.[o.cell]?.foundry?.macro).map((o) => o.id));
  for (const t of layout.terminals ?? []) if (t.device !== refId && !macros.has(t.device) && t.net === net) anchors.push({ x1: t.x, y1: t.y, x2: t.x, y2: t.y });
  if (!anchors.length) return null;
  const gap = (pt: { x: number; y: number }) => Math.min(...anchors.map((k) => Math.max(0, k.x1 - pt.x, pt.x - k.x2) + Math.max(0, k.y1 - pt.y, pt.y - k.y2)));
  const da = gap(a), db = gap(b);
  return Math.abs(da - db) <= g ? null : da < db;
}

export interface MacroHookup {
  layout: LayoutCell;
  /** One per pin reached: the net and the access point (on `layer`). */
  access: { pin: string; net: string; x: number; y: number; layer: LayerName }[];
  notes: string[];
}

/**
 * Draws a placed macro's access in the parent: from each pin the parent connects, a stub (an edge
 * pin, on its own metal, straight out through the keep-out's opening) or a strap one metal up (a pin
 * inside the outline), out past every keep-out to a via stack down to `layer` (default: the second
 * metal, where `routeOpenNets` starts), with a terminal there. Pins already reached are left alone.
 */
export function hookUpMacro(layout: LayoutCell, refId: string, opts: { layer?: LayerName } = {}): MacroHookup {
  const ref = (layout.refs ?? []).find((r) => r.id === refId);
  const cell = ref ? layout.library?.[ref.cell] : undefined;
  if (!ref || !cell?.foundry?.macro) throw new Error(`${refId} is not a placed macro. Place the macro first (Insert → Cell, or MCP patch_layout place_cell with macro).`);
  const rules = layout.rules;
  const g = grid(rules);
  const stack = METAL_STACK.filter((l) => rules.minWidth[l] !== undefined);
  const route = opts.layer ?? stack[1] ?? stack[0];
  const notes: string[] = [];
  const access: MacroHookup["access"] = [];
  const added: LayoutRect[] = [];
  const terminals: LayoutTerminal[] = [];
  const bb = cell.bbox;
  const keepLayers = [...new Set(cell.shapes.filter((s) => s.role === "keepout" && s.layer !== "NWELL").map((s) => s.layer))];
  const cmax = Math.max(0, ...keepLayers.map((l) => clearanceOn(rules, l)));
  // A via stack's widest pad between two metals, so the stack stands clear of the keep-out ring.
  const padOf = (a: LayerName, b: LayerName) => {
    const probe: LayoutRect[] = [];
    pushViaStack(probe, 0, 0, a, b, "_", rules, g);
    return Math.max(0, ...probe.map((s) => Math.max(s.x2 - s.x1, s.y2 - s.y1)));
  };
  const done = new Set((layout.terminals ?? []).filter((t) => t.device === refId).map((t) => t.pin));
  for (const p of cell.pins) {
    const net = ref.nets?.[p.net];
    if (net === undefined || done.has(p.name)) continue;
    done.add(p.name);
    const edge = edgeOf(p, bb);
    const up = edge ? p.layer : stack[stack.indexOf(p.layer) + 1];
    if (!up) {
      notes.push(`${refId}.${p.name}: the pin is on the top metal inside the macro, so nothing reaches it. Connect it by hand.`);
      continue;
    }
    const pad = Math.max(padOf(up, route), rules.minWidth[up] ?? 0);
    // Out past the keep-out rings by the via stack's half pad, a spacing and two routing pitches
    // (the router starts from its track lattice, which must not fall back into the ring).
    const pitch = (rules.minWidth[route] ?? 0) + (rules.minSpacing[route] ?? 0);
    const reach = ceilTo(cmax + pad / 2 + Math.max(rules.minSpacing[up] ?? 0, rules.minSpacing[route] ?? 0) + 2 * pitch, g);
    let wire: Box, end: { x: number; y: number };
    const cxp = Math.round((p.x1 + p.x2) / 2 / g) * g, cyp = Math.round((p.y1 + p.y2) / 2 / g) * g;
    if (edge === "W") (wire = { x1: bb.x1 - reach, y1: p.y1, x2: p.x2, y2: p.y2 }), (end = { x: bb.x1 - reach, y: cyp });
    else if (edge === "E") (wire = { x1: p.x1, y1: p.y1, x2: bb.x2 + reach, y2: p.y2 }), (end = { x: bb.x2 + reach, y: cyp });
    else if (edge === "S") (wire = { x1: p.x1, y1: bb.y1 - reach, x2: p.x2, y2: p.y2 }), (end = { x: cxp, y: bb.y1 - reach });
    else if (edge === "N") (wire = { x1: p.x1, y1: p.y1, x2: p.x2, y2: bb.y2 + reach }), (end = { x: cxp, y: bb.y2 + reach });
    else {
      // A pin inside the outline (a supply strap): a strap on the metal above it, along its length,
      // out of the end that faces what the net connects to in the parent (the far end would leave
      // the wire to go round the whole macro), else out of the nearer end.
      const tall = p.y2 - p.y1 >= p.x2 - p.x1;
      const w = Math.max(tall ? p.x2 - p.x1 : p.y2 - p.y1, rules.minWidth[up] ?? 0);
      const cxp0 = Math.round((p.x1 + p.x2) / 2 / g) * g, cyp0 = Math.round((p.y1 + p.y2) / 2 / g) * g;
      const facing = tall
        ? towardNet(layout, refId, net, refPoint(ref, cxp0, bb.y2 + reach), refPoint(ref, cxp0, bb.y1 - reach), g)
        : towardNet(layout, refId, net, refPoint(ref, bb.x2 + reach, cyp0), refPoint(ref, bb.x1 - reach, cyp0), g);
      if (tall) {
        const north = facing ?? bb.y2 - p.y2 <= p.y1 - bb.y1;
        const x1 = cxp - Math.floor(w / 2 / g) * g;
        wire = north ? { x1, y1: p.y1, x2: x1 + w, y2: bb.y2 + reach } : { x1, y1: bb.y1 - reach, x2: x1 + w, y2: p.y2 };
        end = { x: cxp, y: north ? bb.y2 + reach : bb.y1 - reach };
      } else {
        const east = facing ?? bb.x2 - p.x2 <= p.x1 - bb.x1;
        const y1 = cyp - Math.floor(w / 2 / g) * g;
        wire = east ? { x1: p.x1, y1, x2: bb.x2 + reach, y2: y1 + w } : { x1: bb.x1 - reach, y1, x2: p.x2, y2: y1 + w };
        end = { x: east ? bb.x2 + reach : bb.x1 - reach, y: cyp };
      }
      // The cuts down onto the pin, inside it.
      const pinW = Math.min(p.x2 - p.x1, p.y2 - p.y1);
      const span = tall ? p.y2 - p.y1 : p.x2 - p.x1;
      const cuts: LayoutRect[] = [];
      const n = Math.max(1, Math.min(8, Math.floor(span / 10_000)));
      for (let k = 0; k < n; k++) {
        const t = (k + 0.5) / n;
        const vx = tall ? cxp : Math.round((p.x1 + t * (p.x2 - p.x1)) / g) * g;
        const vy = tall ? Math.round((p.y1 + t * (p.y2 - p.y1)) / g) * g : cyp;
        pushViaStack(cuts, vx, vy, p.layer, up, net, rules, g, { width: pinW, height: pinW });
      }
      added.push(...cuts.map((s) => ({ ...s, ...refBoxOf(ref, s), owner: refId })));
    }
    const pw = refBoxOf(ref, wire);
    added.push({ id: newShapeId("r"), layer: up, ...pw, net, role: "route", owner: refId });
    const at = refPoint(ref, end.x, end.y);
    if (up !== route) {
      const stackShapes: LayoutRect[] = [];
      pushViaStack(stackShapes, at.x, at.y, up, route, net, rules, g);
      added.push(...stackShapes.map((s) => ({ ...s, owner: refId })));
    }
    terminals.push({ device: refId, pin: p.name, net, x: at.x, y: at.y, layer: route });
    access.push({ pin: p.name, net, x: at.x, y: at.y, layer: route });
  }
  const out = withUpdatedBounds(layout, [...layout.shapes, ...added], { terminals: [...layout.terminals, ...terminals] });
  return { layout: out, access, notes };
}

/** `hookUpMacro` on every placed macro of the layout (the top cell's own placements). */
export function hookUpMacros(layout: LayoutCell, opts: { layer?: LayerName } = {}): MacroHookup {
  let L = layout;
  const access: MacroHookup["access"] = [];
  const notes: string[] = [];
  for (const r of layout.refs ?? []) {
    if (!layout.library?.[r.cell]?.foundry?.macro) continue;
    const h = hookUpMacro(L, r.id, opts);
    L = h.layout;
    access.push(...h.access);
    notes.push(...h.notes);
  }
  return { layout: L, access, notes };
}

/** Whether a placement has access wiring of its own (`hookUpMacro`): shapes it owns, or its macro's terminals. */
export const hasHookups = (layout: LayoutCell, refId: string) => layout.shapes.some((s) => s.owner === refId) || (layout.terminals ?? []).some((t) => t.device === refId);

/** Removes a placement's access wiring: the shapes it owns and the terminals of its pins. */
export function stripHookups(layout: LayoutCell, refId: string): LayoutCell {
  if (!hasHookups(layout, refId)) return layout;
  return withUpdatedBounds(
    layout,
    layout.shapes.filter((s) => s.owner !== refId),
    { terminals: (layout.terminals ?? []).filter((t) => t.device !== refId) },
  );
}

/**
 * After a placement was moved, turned, mirrored, renamed, rewired or given a newer macro (`after`
 * from `before`): its access wiring drawn again where the macro now is (on the routing metal it was
 * on), or removed with the placement. A placement that had none is left as it is. The parent's
 * wires to the old access points stay: the ratsnest shows them open until they are routed again.
 */
export function rehookPlacement(before: LayoutCell, after: LayoutCell, oldId: string, newId = oldId): LayoutCell {
  if (!hasHookups(before, oldId)) return after;
  const layer = (before.terminals ?? []).find((t) => t.device === oldId)?.layer;
  const stripped = stripHookups(after, oldId);
  const ref = (stripped.refs ?? []).find((r) => r.id === newId);
  if (!ref || !stripped.library?.[ref.cell]?.foundry?.macro) return stripped;
  return hookUpMacro(stripped, newId, layer ? { layer } : {}).layout;
}

/** The macro placements of a layout's own refs. */
export function macroRefs(layout: LayoutCell): LayoutRef[] {
  return (layout.refs ?? []).filter((r) => !!layout.library?.[r.cell]?.foundry?.macro);
}

// ---------- the tapeout precheck ----------

/** What the project folder holds of a placed macro (null when `macros/<cell>/` is missing). */
export interface PlacedMacroLocal {
  /** The hash of the files on disk. */
  contentHash: string;
  /** The files match their macro.json. */
  hashOk: boolean;
  signoff?: MacroSignoffRecord | null;
  isolatedGround?: MacroIsolatedGround;
}

/**
 * Why a placed macro's files cannot be handed to export and the decks (`provideMacroFiles`, and the
 * app's loader): the project has no copy, its files fail their own hash, or they are of other files
 * than the placement was made from. Null when they can be used.
 */
export function placedMacroFileProblem(f: Pick<LayoutFoundry, "cell" | "macro">, local: Pick<PlacedMacroLocal, "contentHash" | "hashOk"> | null | undefined): string | null {
  const name = f.cell;
  if (!local) return `macros/${name}/ is missing. Harden or import ${name}.`;
  if (!local.hashOk) return `macros/${name}/ was edited by hand. Harden or import ${name} again.`;
  if (f.macro && local.contentHash !== f.macro.contentHash) return `${name} changed since it was placed. Place ${name} again.`;
  return null;
}

/**
 * The net each placement of the macro `f` puts its ground pin on, as the top cell names it, at
 * any depth of the hierarchy (through the placements' net maps, as `flattenLayout` does). The
 * macro's own ground name for a placement that does not map it.
 */
function placedGroundNets(layout: LayoutCell, f: LayoutFoundry): string[] {
  const ground = f.macro!.groundNet;
  // On the core: the parent's ground is the cell's schematic ground, which a harness or pad ring wires
  // out under its own name (the core's 0 as the frame's VGND).
  const nets = flattenLayout(layoutCoreOrSelf(layout))
    .opaque?.filter((o) => o.foundry.macro && o.foundry.structure === f.structure)
    .map((o) => o.pins.find((p) => p.name === ground)?.net ?? ground);
  return nets?.length ? [...new Set(nets)] : [ground];
}

/**
 * The tapeout precheck's view of every macro the layout places (`PrecheckOptions.macroChecks`):
 * its files present, unchanged and of the hash it was placed at, its own sign-off current and clean
 * on `decks` (the package's DRC and LVS decks), and its ground pin on the parent's ground (every
 * placement's, at any depth: the first on another net is the one checked).
 */
export function placedMacroPrechecks(layout: LayoutCell, local: Record<string, PlacedMacroLocal | null | undefined>, opts: { decks: string[]; parentGround?: string }): MacroPrecheck[] {
  return placedMacros(layout).map((f): MacroPrecheck => {
    const cellName = f.cell;
    const m = f.macro!;
    const have = local[cellName];
    const grounds = placedGroundNets(layout, f);
    const groundNet = grounds.find((n) => opts.parentGround && n !== opts.parentGround) ?? grounds[0];
    const ground = { groundNet, ...(opts.parentGround ? { parentGroundNet: opts.parentGround } : {}), ...(have?.isolatedGround ? { isolatedGround: have.isolatedGround } : {}) };
    const short = (h: string) => `${h.slice(0, 12)}…`;
    if (!have) return { cellName, state: "missing_local", blocksSignoff: true, message: `macros/${cellName}/ is missing.`, fix: `Harden or import ${cellName}.`, ...ground };
    if (!have.hashOk) return { cellName, state: "hash_mismatch", blocksSignoff: true, message: `macros/${cellName}/ was edited by hand.`, fix: `Harden or import ${cellName} again.`, ...ground };
    if (have.contentHash !== m.contentHash) return { cellName, state: "hash_mismatch", blocksSignoff: true, message: `${cellName} changed since it was placed.`, fix: `Place ${cellName} again.`, ...ground };
    return { cellName, state: "ready", blocksSignoff: false, message: `${cellName} matches its placement (${short(m.contentHash)}).`, fix: "", signoff: macroSignoffStatus(cellName, m.contentHash, have.signoff, opts.decks), ...ground };
  });
}

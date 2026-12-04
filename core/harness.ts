// A core placed in a shuttle's user area (an analog tile of a shared shuttle, a harness's user project
// area), when the shuttle provides the pads: the area's outline and pin frame come from the
// package (`layout.harnesses`, copied from the shuttle's own template file, which setup
// downloads with a pinned hash and `harnessFrameProblems` checks the frame against). Every pin
// of the frame is drawn where the template puts it; the pins the caller connects are wired to
// the core's pins with the pad ring's router. Pure; nothing here names a PDK or a shuttle.

import { refBoxOf } from "./layout-spatial.ts";
import type { Circuit } from "./netlist.ts";
import { LAYER, deriveRules, isLayer, newShapeId, type Box, type LayerName, type LayoutCell, type LayoutLabel, type LayoutPin, type LayoutRect, type LayoutRef } from "./layout-types.ts";
import type { Pdk, PdkHarness } from "./pdk.ts";
import { PAD_SIDE_NAMES, um, type PadSide } from "./pad-ring-package.ts";
import { checkRouteWires, pinApproaches, routeHookups, type Hookup, type Wire } from "./pad-ring-route.ts";

export interface HarnessInfo {
  id: string;
  label: string;
  shuttles: string[];
  die: Box;
  /** Pins meant for analog signals, then the rest. */
  analogPins: string[];
  otherPins: string[];
  power: { net: string; use: "power" | "ground" }[];
  requirements: string[];
  source: { file: string; url: string };
}

const boxOf = (b: [number, number, number, number]): Box => ({ x1: b[0], y1: b[1], x2: b[2], y2: b[3] });

/** The harnesses a package declares, for the panels, the CLI and the MCP server. */
export function harnessesOf(pdk: Pdk): HarnessInfo[] {
  return Object.entries(pdk.layout?.harnesses ?? {}).map(([id, h]) => {
    const analog = h.analogPrefix ? h.pins.filter((p) => p.name.startsWith(h.analogPrefix!)).map((p) => p.name) : [];
    return { id, label: h.label, shuttles: [...h.shuttles], die: boxOf(h.die), analogPins: analog, otherPins: h.pins.map((p) => p.name).filter((n) => !analog.includes(n)), power: h.power.map((p) => ({ ...p })), requirements: [...h.requirements], source: { ...h.source } };
  });
}

/** What to say when a package has no harness: the shuttles it lists provide pads, but no user area is declared yet. */
export function harnessNote(pdk: Pdk): string | null {
  return harnessesOf(pdk).length ? null : `The ${pdk.manifest.name} package declares no shuttle harness. Add a "layout.harnesses" entry copied from the shuttle's template file (docs/pdk-package-format.md), or place and wire the core in the shuttle's own template by hand.`;
}

function harnessOf(pdk: Pdk, id: string): PdkHarness {
  const h = pdk.layout?.harnesses?.[id];
  if (!h) {
    const ids = Object.keys(pdk.layout?.harnesses ?? {});
    throw new Error(ids.length ? `The ${pdk.manifest.name} package has no harness "${id}". Pick one of: ${ids.join(", ")}.` : harnessNote(pdk)!);
  }
  return h;
}

// ---------- the template file ----------

export interface DefPin {
  name: string;
  /** The template's layer name ("met4"), and the package's layout layer for it (null when the package has none). */
  defLayer: string;
  layer: LayerName | null;
  box: Box;
  direction: string;
  use: string;
}

/**
 * The die area, pins and special nets of a DEF file, in nm. A pin's PORT rectangle is moved to
 * its PLACED/FIXED point with its orientation (N, S, E, W and their flips). Layer names are
 * mapped to layout layers through the package's `layout.layers[*].name`.
 */
export function parseDefPins(text: string, pdk?: Pdk): { die: Box; pins: DefPin[]; specialNets: { name: string; use: string }[] } {
  const units = Number(/^\s*UNITS\s+DISTANCE\s+MICRONS\s+(\d+)\s*;/m.exec(text)?.[1] ?? "1000");
  const nm = (v: string) => Math.round((Number(v) * 1000) / units);
  const dieM = /^\s*DIEAREA\s*\(\s*(-?\d+)\s+(-?\d+)\s*\)\s*\(\s*(-?\d+)\s+(-?\d+)\s*\)\s*;/m.exec(text);
  if (!dieM) throw new Error("The template file has no DIEAREA. Check that it is the shuttle's DEF template, then run setup again.");
  const die = { x1: nm(dieM[1]), y1: nm(dieM[2]), x2: nm(dieM[3]), y2: nm(dieM[4]) };
  const layerOf = new Map(Object.entries(pdk?.layout?.layers ?? {}).map(([k, v]) => [v.name.toLowerCase(), k as LayerName]));
  const pins: DefPin[] = [];
  const section = /^\s*PINS\s+\d+\s*;([\s\S]*?)^\s*END\s+PINS/m.exec(text)?.[1] ?? "";
  for (const stmt of section.split(";")) {
    const name = /^\s*-\s+(\S+)/.exec(stmt)?.[1];
    if (!name) continue;
    const lay = /\+\s*LAYER\s+(\S+)\s*\(\s*(-?\d+)\s+(-?\d+)\s*\)\s*\(\s*(-?\d+)\s+(-?\d+)\s*\)/.exec(stmt);
    const at = /\+\s*(?:PLACED|FIXED)\s*\(\s*(-?\d+)\s+(-?\d+)\s*\)\s*(\w+)/.exec(stmt);
    if (!lay || !at) continue;
    const [x1, y1, x2, y2] = [lay[2], lay[3], lay[4], lay[5]].map(Number);
    const px = Number(at[1]), py = Number(at[2]);
    // DEF orientations: N as drawn, S turned 180°, W 90°, E 270°; F* mirrored about the y axis first.
    const o = at[3];
    const turn = (x: number, y: number): [number, number] => {
      const mx = o.startsWith("F") ? -x : x;
      const r = o.replace(/^F/, "");
      return r === "S" ? [-mx, -y] : r === "W" ? [-y, mx] : r === "E" ? [y, -mx] : [mx, y];
    };
    const a = turn(x1, y1), b = turn(x2, y2);
    const box = { x1: nm(String(px + Math.min(a[0], b[0]))), y1: nm(String(py + Math.min(a[1], b[1]))), x2: nm(String(px + Math.max(a[0], b[0]))), y2: nm(String(py + Math.max(a[1], b[1]))) };
    pins.push({ name, defLayer: lay[1], layer: layerOf.get(lay[1].toLowerCase()) ?? null, box, direction: (/\+\s*DIRECTION\s+(\w+)/.exec(stmt)?.[1] ?? "INOUT").toLowerCase(), use: (/\+\s*USE\s+(\w+)/.exec(stmt)?.[1] ?? "SIGNAL").toLowerCase() });
  }
  const specialNets: { name: string; use: string }[] = [];
  const special = /^\s*SPECIALNETS\s+\d+\s*;([\s\S]*?)^\s*END\s+SPECIALNETS/m.exec(text)?.[1] ?? "";
  for (const stmt of special.split(";")) {
    const m = /^\s*-\s+(\S+)[\s\S]*?\+\s*USE\s+(\w+)/.exec(stmt);
    if (m) specialNets.push({ name: m[1], use: m[2].toLowerCase() });
  }
  return { die, pins, specialNets };
}

/**
 * How the package's declared frame differs from the shuttle's template file: the outline, each
 * pin's layer, rectangle and direction, pins on one side only, and the special nets. Empty when
 * they agree exactly. Setup runs this after downloading the file; the tests run it on a copy.
 */
export function harnessFrameProblems(pdk: Pdk, id: string, defText: string): string[] {
  const h = harnessOf(pdk, id);
  const def = parseDefPins(defText, pdk);
  const out: string[] = [];
  const same = (a: Box, b: Box) => a.x1 === b.x1 && a.y1 === b.y1 && a.x2 === b.x2 && a.y2 === b.y2;
  const words = (b: Box) => `(${um(b.x1)}, ${um(b.y1)})–(${um(b.x2)}, ${um(b.y2)})`;
  if (!same(def.die, boxOf(h.die))) out.push(`outline: the package declares ${words(boxOf(h.die))}, the template ${words(def.die)}`);
  const byName = new Map(def.pins.map((p) => [p.name, p]));
  for (const p of h.pins) {
    const d = byName.get(p.name);
    if (!d) {
      out.push(`${p.name}: in the package, not in the template`);
      continue;
    }
    byName.delete(p.name);
    if (d.layer !== p.layer) out.push(`${p.name}: on ${p.layer} in the package, on ${d.defLayer} (${d.layer ?? "no layout layer"}) in the template`);
    if (!same(d.box, boxOf(p.box))) out.push(`${p.name}: at ${words(boxOf(p.box))} in the package, ${words(d.box)} in the template`);
    if (d.direction !== p.direction) out.push(`${p.name}: ${p.direction} in the package, ${d.direction} in the template`);
  }
  for (const name of byName.keys()) out.push(`${name}: in the template, not in the package`);
  const pw = new Set(h.power.map((p) => `${p.net}/${p.use}`)), dw = new Set(def.specialNets.map((p) => `${p.name}/${p.use}`));
  for (const k of pw) if (!dw.has(k)) out.push(`supply ${k.replace("/", " (")}): in the package, not among the template's special nets`);
  for (const k of dw) if (!pw.has(k)) out.push(`supply ${k.replace("/", " (")}): among the template's special nets, not in the package`);
  return out;
}

// ---------- placing a core ----------

export interface HarnessOptions {
  /** Key of the package's `layout.harnesses`. */
  harness: string;
  /** Harness pin -> core net (a port of the core) to wire to it. */
  connections: Record<string, string>;
  /** Harness supply or ground net -> the core net brought out under that name (the template gives them no geometry). */
  power?: Record<string, string>;
  /** Where the core's lower left corner goes, nm in the area's coordinates; the middle of the area when left out. */
  at?: { x: number; y: number };
  /** Name of the top cell (default `<core>_<harness>`). */
  name?: string;
}

export interface HarnessResult {
  layout: LayoutCell;
  /** Sentences about what was done and what is left to check by hand. */
  notes: string[];
}

const sideOf = (b: Box, die: Box): PadSide | null => (b.y1 <= die.y1 ? "S" : b.y2 >= die.y2 ? "N" : b.x1 <= die.x1 ? "W" : b.x2 >= die.x2 ? "E" : null);

/** Harness pins for the core's ports, in order: analog pins for every port that is not a supply or ground. */
export function suggestHarnessConnections(core: LayoutCell, pdk: Pdk, id: string, supplies: string[] = []): { connections: Record<string, string>; power: Record<string, string> } {
  const info = harnessesOf(pdk).find((h) => h.id === id);
  if (!info) harnessOf(pdk, id);
  const supply = /^(vdd|vcc|vdda|vddd|avdd|dvdd|vpwr|vccd\d?|vdd\d|vdpwr|vapwr)$/i, ground = /^(vss|gnd|vssa|vssd|agnd|dgnd|vgnd|vssd\d?|0)$/i;
  const signals = core.ports.filter((p) => !supplies.includes(p) && !supply.test(p) && !ground.test(p));
  const pins = info!.analogPins.length ? info!.analogPins : info!.otherPins;
  const connections: Record<string, string> = {};
  signals.slice(0, pins.length).forEach((net, i) => (connections[pins[i]] = net));
  const power: Record<string, string> = {};
  const vdd = core.ports.find((p) => supply.test(p)), vss = core.ports.find((p) => ground.test(p));
  for (const p of info!.power) {
    if (p.use === "power" && vdd && !Object.values(power).includes(vdd)) power[p.net] = vdd;
    if (p.use === "ground" && vss && !Object.values(power).includes(vss)) power[p.net] = vss;
  }
  return { connections, power };
}

/**
 * Places a core in a shuttle's user area: the area's outline, every pin of its frame drawn where
 * the template puts it (metal, pin shape and label), the pins in `connections` wired to the core
 * pins of their nets (the pad ring's router: a landing on the pin's own layer, tracks around the
 * core, a stub into the core pin), and the core's supply and ground pins brought out under the
 * template's supply names. The core's nets take the harness names in the top cell. Throws with
 * what to do when a pin or a net is wrong or a wire cannot be drawn.
 */
export function placeInHarness(core: LayoutCell, pdk: Pdk, opts: HarnessOptions): HarnessResult {
  const h = harnessOf(pdk, opts.harness);
  if (core.chip) throw new Error(`${core.name} is a chip with a pad ring. Remove its pad ring first (the shuttle provides the pads), then place the core in the harness.`);
  if (core.harness) throw new Error(`${core.name} is already placed in a harness. Take the core out first, then place it again.`);
  const rules = deriveRules(pdk);
  const grid = pdk.layout?.grid && pdk.layout.grid > 0 ? pdk.layout.grid : 5;
  const snap = (v: number) => Math.round(v / grid) * grid;
  const die = boxOf(h.die);
  const H = h.route.horizontal, V = h.route.vertical;
  if (!isLayer(H) || !isLayer(V)) throw new Error(`The harness's routing layers (${H}, ${V}) are not layout layers. Fix layout.harnesses.${opts.harness}.route in the package.`);
  const notes: string[] = [];
  const pinDecl = new Map(h.pins.map((p) => [p.name, p]));
  const ports = new Set(core.ports);
  const used = new Map<string, string>();
  for (const [pin, net] of Object.entries(opts.connections)) {
    const d = pinDecl.get(pin);
    if (!d) throw new Error(`The ${h.label} has no pin "${pin}". Pick one of its pins (${h.pins.slice(0, 12).map((p) => p.name).join(", ")}, ...), then place the core again.`);
    if (!isLayer(d.layer)) throw new Error(`The ${h.label}'s pin ${pin} is on "${d.layer}", which is not a layout layer. Fix the pin in the package.`);
    if (!ports.has(net)) throw new Error(`The core has no port "${net}" for ${pin}. Pick one of its ports (${core.ports.join(", ")}), or add a pin for "${net}" to the core, then place it again.`);
    if (used.has(net)) throw new Error(`The core's ${net} is wired to both ${used.get(net)} and ${pin}. Wire each core net to one pin, then place the core again.`);
    if (!core.pins.some((p) => p.net === net)) throw new Error(`The core has no pin for its net ${net}. Give ${net} a pin in the core's layout, then place it again.`);
    used.set(net, pin);
  }
  const power = opts.power ?? {};
  const powerNames = new Map(h.power.map((p) => [p.net, p.use]));
  for (const [name, net] of Object.entries(power)) {
    if (!powerNames.has(name)) throw new Error(`The ${h.label} names no supply "${name}". Use one of: ${[...powerNames.keys()].join(", ") || "none"}.`);
    if (!core.pins.some((p) => p.net === net)) throw new Error(`The core has no pin on ${net} to bring out as ${name}. Give ${net} a pin in the core's layout (generate it with supply pins), then place it again.`);
    if (used.has(net)) throw new Error(`The core's ${net} is wired to the pin ${used.get(net)} and brought out as ${name}. Use it for one of them, then place the core again.`);
  }

  // The core: in the middle of the area unless placed, on the grid, inside the routing margin.
  const cb = core.bbox;
  const trackW = Math.max(h.route.width, rules.minWidth[H] ?? 0, rules.minWidth[V] ?? 0);
  const pitch = Math.ceil((trackW + Math.max(h.route.spacing, rules.minSpacing[H] ?? 0, rules.minSpacing[V] ?? 0) + trackW) / grid) * grid;
  const usedPins = Object.keys(opts.connections).map((p) => pinDecl.get(p)!);
  const depth = Math.max(0, ...h.pins.map((p) => {
    const b = boxOf(p.box);
    const s = sideOf(b, die);
    return s === "S" ? b.y2 - die.y1 : s === "N" ? die.y2 - b.y1 : s === "W" ? b.x2 - die.x1 : s === "E" ? die.x2 - b.x1 : 0;
  }));
  const channel = h.route.margin + (usedPins.length + 1) * pitch;
  // Unless placed, the core sits as near its pins as the routing allows (short wires keep the
  // antenna ratio of a gate wired to a pin low): beside the edge most of them are on, centred on them.
  const cw = cb.x2 - cb.x1, ch = cb.y2 - cb.y1;
  const room0 = depth + channel;
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const sides = usedPins.map((p) => sideOf(boxOf(p.box), die));
  const count = (k: PadSide) => sides.filter((x) => x === k).length;
  const near = (["S", "N", "W", "E"] as PadSide[]).sort((a, b) => count(b) - count(a))[0];
  const mid = (axis: "x" | "y") => (usedPins.length ? usedPins.reduce((a, p) => a + (axis === "x" ? p.box[0] + p.box[2] : p.box[1] + p.box[3]) / 2, 0) / usedPins.length : axis === "x" ? (die.x1 + die.x2) / 2 : (die.y1 + die.y2) / 2);
  let ax = (die.x1 + die.x2 - cw) / 2, ay = (die.y1 + die.y2 - ch) / 2;
  if (usedPins.length && count(near)) {
    if (near === "S" || near === "N") {
      ax = clamp(mid("x") - cw / 2, die.x1 + room0, die.x2 - room0 - cw);
      ay = near === "S" ? die.y1 + room0 : die.y2 - room0 - ch;
    } else {
      ay = clamp(mid("y") - ch / 2, die.y1 + room0, die.y2 - room0 - ch);
      ax = near === "W" ? die.x1 + room0 : die.x2 - room0 - cw;
    }
  }
  const x0 = opts.at ? snap(opts.at.x - cb.x1) : Math.ceil(ax / grid) * grid - cb.x1;
  const y0 = opts.at ? snap(opts.at.y - cb.y1) : Math.ceil(ay / grid) * grid - cb.y1;
  const nets: Record<string, string> = Object.fromEntries(core.ports.map((p) => [p, p]));
  for (const [pin, net] of Object.entries(opts.connections)) nets[net] = pin;
  for (const [name, net] of Object.entries(power)) nets[net] = name;
  const coreRef: LayoutRef = { id: "CORE", cell: core.name, x: x0, y: y0, rot: 0, nets };
  const coreBox = refBoxOf(coreRef, cb);
  const room = depth + channel;
  if (coreBox.x1 < die.x1 + room || coreBox.y1 < die.y1 + room || coreBox.x2 > die.x2 - room || coreBox.y2 > die.y2 - room) {
    const needW = cb.x2 - cb.x1 + 2 * room, needH = cb.y2 - cb.y1 + 2 * room;
    throw new Error(`The core (${um(cb.x2 - cb.x1)} × ${um(cb.y2 - cb.y1)}) ${opts.at ? "placed there leaves" : "leaves"} too little room in the ${h.label} (${um(die.x2 - die.x1)} × ${um(die.y2 - die.y1)}) for the wiring to its pins: it needs ${um(room)} on every side${needW > die.x2 - die.x1 || needH > die.y2 - die.y1 ? `, so the core must be at most ${um(die.x2 - die.x1 - 2 * room)} × ${um(die.y2 - die.y1 - 2 * room)}` : ""}. ${opts.at ? "Move the core towards the middle, or l" : "L"}ay the core out smaller, then place it again.`);
  }

  // Connections.
  const hookups: Hookup[] = [];
  for (const [pin, net] of Object.entries(opts.connections)) {
    const d = pinDecl.get(pin)!;
    const b = boxOf(d.box);
    const side = sideOf(b, die);
    if (!side) throw new Error(`The ${h.label}'s pin ${pin} is not on the area's edge, so the router cannot reach it. Wire it by hand.`);
    const cp = core.pins.find((q) => q.net === net)!;
    hookups.push({ net: pin, side, pin: b, layer: d.layer as LayerName, what: `pin ${pin}`, core: { ...cp, ...refBoxOf(coreRef, cp), net: pin }, band: side });
  }
  const approaches = pinApproaches(core, trackW);
  const opposite: Record<PadSide, PadSide> = { S: "N", N: "S", E: "W", W: "E" };
  for (const k of hookups) {
    const net = opts.connections[k.net];
    const sides = approaches.get(net) ?? [];
    const side = sides.find((s) => s !== opposite[k.side]);
    if (!side) {
      throw new Error(sides.length
        ? `${k.what} is on the ${PAD_SIDE_NAMES[k.side]} edge, and the core's ${net} pin can only be reached from the ${PAD_SIDE_NAMES[sides[0]]} side. Wire ${net} to a pin on another edge, or move the core's pin, then place it again.`
        : `The core's ${net} pin cannot be reached from outside the core: every straight way out on its ${LAYER[k.core.layer].label} crosses other nets. Move the pin to the core's edge, then place it again.`);
    }
    k.band = side;
  }
  const wires = routeHookups(hookups, { die, edge: 0, depth, coreBox, H, V, w: trackW, pitch, margin: h.route.margin, rules, grid });
  // The frame's pins are metal of their own nets: the wiring keeps its spacing from the others.
  const pinWires: Wire[] = h.pins.filter((p) => isLayer(p.layer)).map((p) => ({ layer: p.layer as LayerName, box: boxOf(p.box), net: p.name }));
  checkRouteWires([...wires, ...pinWires.filter((p) => !opts.connections[p.net])], core, coreRef, coreBox, rules, `the ${h.label}'s pin`);

  // The top cell.
  const shapes: LayoutRect[] = [
    ...wires.map((x) => ({ id: newShapeId("hw"), layer: x.layer, ...x.box, net: x.net, role: "route" as const })),
    ...pinWires.map((x) => ({ id: newShapeId("hp"), layer: x.layer, ...x.box, net: x.net, role: "route" as const })),
    { id: newShapeId("b"), layer: "BOUNDARY", ...die, role: "cell" },
  ];
  const pins: LayoutPin[] = pinWires.map((x) => ({ name: x.net, net: x.net, layer: x.layer, ...x.box }));
  const labels: LayoutLabel[] = pinWires.map((x) => ({ text: x.net, layer: x.layer, x: snap((x.box.x1 + x.box.x2) / 2), y: snap((x.box.y1 + x.box.y2) / 2) }));
  // Supplies: the core's own supply pins, under the template's names.
  for (const [name, net] of Object.entries(power)) {
    for (const p of core.pins.filter((q) => q.net === net)) {
      const b = refBoxOf(coreRef, p);
      pins.push({ name, net: name, layer: p.layer, ...b });
    }
  }
  const unwired = h.pins.filter((p) => !opts.connections[p.name]).map((p) => p.name);
  notes.push(`Pin frame and outline from ${h.source.file} (${h.source.url}); setup downloads that file with its hash pinned and checks this frame against it.`);
  if (unwired.length) notes.push(`${unwired.length} pin${unwired.length === 1 ? " is" : "s are"} drawn but not wired (${unwired.slice(0, 8).join(", ")}${unwired.length > 8 ? ", ..." : ""}); tie off or drive the ones the shuttle requires.`);
  const powerOut = Object.entries(power);
  if (h.power.length) notes.push(powerOut.length ? `${powerOut.map(([n, c]) => `${c} is brought out as ${n}`).join("; ")}, on the core's own rail pins. The template gives the supplies no geometry: draw the power stripes the shuttle asks for (layer, width, place) before submitting.` : `The template names ${h.power.map((p) => p.net).join(" and ")} with no geometry: bring the core's supply and ground out under those names (the power option) and draw the stripes the shuttle asks for.`);
  for (const r of h.requirements) notes.push(r);
  const name = (opts.name ?? `${core.name}_${opts.harness}`).replace(/[^A-Za-z0-9_$]/g, "_");
  const layout: LayoutCell = {
    name,
    pdk: pdk.id,
    lambda: rules.lambda,
    shapes,
    labels,
    pins,
    devices: [],
    terminals: [],
    ports: [...new Set(pins.map((p) => p.net))],
    bbox: die,
    rules,
    notes: [],
    refs: [coreRef],
    library: { [core.name]: core },
    harness: { id: opts.harness, label: h.label, die, core: coreRef.id, connections: { ...opts.connections }, power: { ...power } },
  };
  return { layout, notes };
}

/** The core a harnessed layout was made around (the layout itself otherwise). */
export function harnessCore(layout: LayoutCell): LayoutCell {
  if (!layout.harness) return layout;
  const ref = layout.refs?.find((r) => r.id === layout.harness!.core);
  const def = ref ? layout.library?.[ref.cell] : undefined;
  if (!def) throw new Error(`${layout.name} has lost its core placement. Place the core's layout in the harness again.`);
  return def;
}

/**
 * The schematic as the harnessed top cell names it: each core net wired to a harness pin, or
 * brought out as a harness supply, takes that name (the foundry decks compare the top cell).
 */
export function harnessCircuit(circuit: Circuit, layout: LayoutCell): Circuit {
  const hp = layout.harness;
  if (!hp) return circuit;
  const map = new Map<string, string>();
  for (const [pin, net] of Object.entries(hp.connections)) map.set(net, pin);
  for (const [name, net] of Object.entries(hp.power)) map.set(net, name);
  const r = (n: string) => map.get(n) ?? n;
  return {
    ...circuit,
    // The ground keeps its simulator name: a netlist writes the ground as node 0, and the decks
    // must see the harness's own name for it instead.
    ground: circuit.ground,
    instances: circuit.instances.map((i) => ("nets" in i && Array.isArray(i.nets) ? { ...i, nets: i.nets.map(r) } : "conn" in i ? { ...i, conn: Object.fromEntries(Object.entries(i.conn).map(([k, v]) => [k, r(v)])) } : i)) as Circuit["instances"],
    ...(circuit.ports ? { ports: circuit.ports.map(r) } : {}),
  };
}

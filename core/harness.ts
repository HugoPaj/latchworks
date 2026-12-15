// A core placed in a shuttle's user area (an analog tile of a shared shuttle, a harness's user project
// area), when the shuttle provides the pads: the area's outline and pin frame come from the
// package (`layout.harnesses`, copied from the shuttle's own template file, which setup
// downloads with a pinned hash and `harnessFrameProblems` checks the frame against). Every pin
// of the frame is drawn where the template puts it; the pins the caller connects are wired to
// the core's pins with the pad ring's router. Pure; nothing here names a PDK or a shuttle.

import { readGds } from "./gds.ts";
import { refBoxOf } from "./layout-spatial.ts";
import type { Circuit } from "./netlist.ts";
import { deriveRules, layerLabel, isLayer, newShapeId, type Box, type HarnessPlacement, type LayerName, type LayoutCell, type LayoutLabel, type LayoutPin, type LayoutRect, type LayoutRef } from "./layout-types.ts";
import { pushViaStack } from "./layout-via-stack.ts";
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
    // A pin drawn at several places is one pin; a supply the frame has pins for is listed with the supplies.
    const names = [...new Set(h.pins.map((p) => p.name))];
    const analog = h.analogPrefix ? names.filter((n) => n.startsWith(h.analogPrefix!)) : [];
    const supplies = new Set(h.power.map((p) => p.net));
    return { id, label: h.label, shuttles: [...h.shuttles], die: boxOf(h.die), analogPins: analog, otherPins: names.filter((n) => !analog.includes(n) && !supplies.has(n)), power: h.power.map((p) => ({ ...p })), requirements: [...h.requirements], source: { ...h.source } };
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
 * pin's layer, rectangle and direction, pins on one side only, and the supplies (every special net
 * of the template is one, and each is a special net or a pin of the frame). A pin the template
 * draws at several places is declared once per place. Empty when they agree exactly (with the
 * template's coordinates rounded to `source.snap` when the package gives one). Setup runs this
 * after downloading the file; the tests run it on a copy.
 */
export function harnessFrameProblems(pdk: Pdk, id: string, defText: string): string[] {
  const h = harnessOf(pdk, id);
  const def = parseDefPins(defText, pdk);
  const out: string[] = [];
  const same = (a: Box, b: Box) => a.x1 === b.x1 && a.y1 === b.y1 && a.x2 === b.x2 && a.y2 === b.y2;
  const words = (b: Box) => `(${um(b.x1)}, ${um(b.y1)})–(${um(b.x2)}, ${um(b.y2)})`;
  if (!same(def.die, boxOf(h.die))) out.push(`outline: the package declares ${words(boxOf(h.die))}, the template ${words(def.die)}`);
  const g = h.source.snap;
  const snapped = (b: Box): Box => (g && g > 0 ? { x1: Math.round(b.x1 / g) * g, y1: Math.round(b.y1 / g) * g, x2: Math.round(b.x2 / g) * g, y2: Math.round(b.y2 / g) * g } : b);
  const byName = new Map<string, DefPin[]>();
  for (const p of def.pins) byName.set(p.name, [...(byName.get(p.name) ?? []), { ...p, box: snapped(p.box) }]);
  const left = (name: string) => byName.get(name) ?? [];
  // A pin drawn at several places: the places are matched by rectangle first, so one moved place is reported as that.
  const exact = new Set<number>();
  h.pins.forEach((p, i) => {
    const k = left(p.name).findIndex((d) => same(d.box, boxOf(p.box)));
    if (k < 0) return;
    exact.add(i);
    const d = left(p.name).splice(k, 1)[0];
    if (d.layer !== p.layer) out.push(`${p.name}: on ${p.layer} in the package, on ${d.defLayer} (${d.layer ?? "no layout layer"}) in the template`);
    if (d.direction !== p.direction) out.push(`${p.name}: ${p.direction} in the package, ${d.direction} in the template`);
  });
  for (const [i, p] of h.pins.entries()) {
    if (exact.has(i)) continue;
    const d = left(p.name).shift();
    if (!d) {
      out.push(`${p.name}: in the package, not in the template`);
      continue;
    }
    if (d.layer !== p.layer) out.push(`${p.name}: on ${p.layer} in the package, on ${d.defLayer} (${d.layer ?? "no layout layer"}) in the template`);
    if (!same(d.box, boxOf(p.box))) out.push(`${p.name}: at ${words(boxOf(p.box))} in the package, ${words(d.box)} in the template`);
    if (d.direction !== p.direction) out.push(`${p.name}: ${p.direction} in the package, ${d.direction} in the template`);
  }
  for (const [name, rest] of byName) rest.forEach(() => out.push(`${name}: in the template, not in the package`));
  const pw = new Set(h.power.map((p) => `${p.net}/${p.use}`)), dw = new Set(def.specialNets.map((p) => `${p.name}/${p.use}`));
  const framePin = new Set(h.pins.map((p) => p.name));
  for (const k of pw) if (!dw.has(k) && !framePin.has(k.split("/")[0])) out.push(`supply ${k.replace("/", " (")}): in the package, not among the template's special nets or the frame's pins`);
  for (const k of dw) if (!pw.has(k)) out.push(`supply ${k.replace("/", " (")}): among the template's special nets, not in the package`);
  return out;
}

/**
 * The frame as the shuttle's own empty layout draws it: each pin's metal (reaching `emptyLayout.reach`
 * past the outline where the pin ends on it) and its pin rectangle as the template puts it, then the
 * pins the empty layout draws that the template leaves out (on other layers). Without `emptyLayout`,
 * the template's pins as they are.
 */
export function framePins(h: PdkHarness): { name: string; layer: string; metal: Box; pin: Box }[] {
  const e = h.emptyLayout;
  const r = e?.reach ?? 0;
  const [X1, Y1, X2, Y2] = h.die;
  const grow = (b: Box): Box => (r > 0 ? { x1: b.x1 === X1 ? b.x1 - r : b.x1, y1: b.y1 === Y1 ? b.y1 - r : b.y1, x2: b.x2 === X2 ? b.x2 + r : b.x2, y2: b.y2 === Y2 ? b.y2 + r : b.y2 } : b);
  return [
    ...h.pins.map((p) => ({ name: p.name, layer: p.layer, metal: grow(boxOf(p.box)), pin: boxOf(p.box) })),
    ...(e?.pins ?? []).map((p) => ({ name: p.name, layer: p.layer, metal: boxOf(p.box), pin: boxOf(p.box) })),
  ];
}

/**
 * How the frame the package draws (`framePins`) differs from the shuttle's own empty layout of the
 * area (`emptyLayout.file`, GDSII; the caller unzips a `.gz`): every rectangle on a layer the frame uses, and any
 * shape on another of the package's layers that reaches outside the outline, must be the same, as the
 * shuttle's precheck compares the design with that layout outside the outline (an XOR). Empty when
 * they agree. Setup runs this after downloading the file; the tests run it on a copy.
 */
export function emptyLayoutProblems(pdk: Pdk, id: string, gds: Uint8Array): string[] {
  const h = harnessOf(pdk, id);
  if (!h.emptyLayout) return [`${id} declares no emptyLayout.`];
  if (gds[0] === 0x1f && gds[1] === 0x8b) return ["the file is gzipped: unzip it first"];
  const lib = readGds(gds);
  const top = lib.cells.find((c) => c.name === h.top) ?? (lib.cells.length === 1 ? lib.cells[0] : undefined);
  if (!top) return [`the file has no cell ${h.top ?? "(one top cell)"}: its cells are ${lib.cells.map((c) => c.name).slice(0, 6).join(", ")}`];
  if (top.refs?.length) return [`${top.name} places other cells; an empty layout is one flat cell`];
  const nm = (v: number) => Math.round(v * lib.dbUnit * 1e9);
  const layerOfGds = new Map<string, string>();
  for (const [k, v] of Object.entries(pdk.layout?.layers ?? {})) if (v.gds) layerOfGds.set(`${v.gds[0]}/${v.gds[1]}`, k);
  const key = (layer: string, b: Box) => `${layer} (${um(b.x1)}, ${um(b.y1)})–(${um(b.x2)}, ${um(b.y2)})`;
  const want = new Map<string, number>();
  const used = new Set<string>();
  for (const p of framePins(h)) {
    want.set(key(p.layer, p.metal), (want.get(key(p.layer, p.metal)) ?? 0) + 1);
    used.add(p.layer);
  }
  const out: string[] = [];
  const die = boxOf(h.die);
  const have = new Map<string, number>();
  const boxOfPoints = (pts: [number, number][]): Box => ({ x1: nm(Math.min(...pts.map((p) => p[0]))), y1: nm(Math.min(...pts.map((p) => p[1]))), x2: nm(Math.max(...pts.map((p) => p[0]))), y2: nm(Math.max(...pts.map((p) => p[1]))) });
  const shapes: { layer: string; box: Box | null; extent: Box | null }[] = [
    ...(top.boxes ?? []).map((b) => ({ layer: `${b.layer}/${b.datatype}`, box: { x1: nm(b.x1), y1: nm(b.y1), x2: nm(b.x2), y2: nm(b.y2) } as Box | null, extent: null as Box | null })),
    ...(top.polygons ?? []).map((q) => {
      // A rectangle: four distinct corners (the closing point aside), each on two of the box's sides.
      const xs = [...new Set(q.points.map((pt) => pt[0]))], ys = [...new Set(q.points.map((pt) => pt[1]))];
      const corners = new Set(q.points.map((pt) => `${pt[0]},${pt[1]}`));
      const rect = xs.length === 2 && ys.length === 2 && corners.size === 4 && q.points.length <= 5;
      return { layer: `${q.layer}/${q.datatype}`, box: rect ? boxOfPoints(q.points) : null, extent: boxOfPoints(q.points) };
    }),
    // A path's extent, widened by its width on every side (enough to tell inside from outside).
    ...(top.paths ?? []).map((q) => {
      const b = boxOfPoints(q.points), w = nm(q.width ?? 0);
      return { layer: `${q.layer}/${q.datatype}`, box: null as Box | null, extent: { x1: b.x1 - w, y1: b.y1 - w, x2: b.x2 + w, y2: b.y2 + w } };
    }),
  ];
  for (const s of shapes) {
    const layer = layerOfGds.get(s.layer);
    if (!layer) continue;
    const e = s.box ?? s.extent!;
    const outside = e.x1 < die.x1 || e.y1 < die.y1 || e.x2 > die.x2 || e.y2 > die.y2;
    if (!used.has(layer) && !outside) continue;
    if (!s.box) {
      out.push(`a shape on ${layer} that is not a rectangle: the frame draws rectangles only`);
      continue;
    }
    have.set(key(layer, s.box), (have.get(key(layer, s.box)) ?? 0) + 1);
  }
  for (const [k, n] of want) if ((have.get(k) ?? 0) < n) out.push(`${k}: drawn by the package, not in the empty layout`);
  for (const [k, n] of have) if ((want.get(k) ?? 0) < n) out.push(`${k}: in the empty layout, not drawn by the package`);
  return out;
}

// ---------- placing a core ----------

export interface HarnessOptions {
  /** Key of the package's `layout.harnesses`. */
  harness: string;
  /** Harness pin -> core net (a port of the core) to wire to it. */
  connections: Record<string, string>;
  /** Harness supply or ground net -> the core net brought out under that name: wired to the frame's pin of that name when it has one, else as a stripe or on the core's own rail pins. */
  power?: Record<string, string>;
  /** Where the core's lower left corner goes, nm in the area's coordinates; the middle of the area when left out. */
  at?: { x: number; y: number };
  /** Name of the top cell (default: the name the shuttle fixes, `top`; else the package's `submission.topPrefix` and the core's name; else `<core>_<harness>`). */
  name?: string;
  /** Tie the frame pins the package's `tie` names to their supply when they are left unwired (default true). */
  tie?: boolean;
}

export interface HarnessResult {
  layout: LayoutCell;
  /** Sentences about what was done and what is left to check by hand. */
  notes: string[];
}

const sideOf = (b: Box, die: Box): PadSide | null => (b.y1 <= die.y1 ? "S" : b.y2 >= die.y2 ? "N" : b.x1 <= die.x1 ? "W" : b.x2 >= die.x2 ? "E" : null);

/**
 * Harness pins for the core's ports: a port named as a frame pin (case aside) goes to that pin, every
 * other port that is not a supply or ground to the analog pins in turn (the other pins when the area
 * has no analog pins).
 */
export function suggestHarnessConnections(core: LayoutCell, pdk: Pdk, id: string, supplies: string[] = []): { connections: Record<string, string>; power: Record<string, string> } {
  const info = harnessesOf(pdk).find((h) => h.id === id);
  if (!info) harnessOf(pdk, id);
  const supply = /^(vdd|vcc|vdda|vddd|avdd|dvdd|vpwr|vccd\d?|vdd\d|vdpwr|vapwr)$/i, ground = /^(vss|gnd|vssa|vssd|agnd|dgnd|vgnd|vssd\d?|0)$/i;
  const signals = core.ports.filter((p) => !supplies.includes(p) && !supply.test(p) && !ground.test(p));
  const connections: Record<string, string> = {};
  // A port named as a frame pin (a clock on the shuttle's own clk) goes to that pin; the rest to the
  // analog pins in turn, or to the other pins when the area has none.
  const frame = [...info!.analogPins, ...info!.otherPins];
  for (const net of signals) {
    const same = frame.find((p) => p.toLowerCase() === net.toLowerCase());
    if (same && !(same in connections)) connections[same] = net;
  }
  const pins = (info!.analogPins.length ? info!.analogPins : info!.otherPins).filter((p) => !(p in connections));
  signals.filter((n) => !Object.values(connections).includes(n)).slice(0, pins.length).forEach((net, i) => (connections[pins[i]] = net));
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
 * core, a stub into the core pin), and the core's supply and ground brought out under the
 * template's supply names: wired to the frame's supply pins where it has them (of a pin drawn at
 * several places, the place nearest the wired signal pins), else as the shuttle's stripes or on the
 * core's own rail pins. The core's nets take the harness names in the top cell. Throws with
 * what to do when a pin or a net is wrong or a wire cannot be drawn.
 */
export function placeInHarness(core: LayoutCell, pdk: Pdk, opts: HarnessOptions): HarnessResult {
  const h = harnessOf(pdk, opts.harness);
  if (core.chip) throw new Error(`${core.name} is a chip with a pad ring. Remove its pad ring first (the shuttle provides the pads), then place the core in the harness.`);
  if (core.harness) throw new Error(`${core.name} is already placed in a harness. Take the core out first, then place it again.`);
  if (core.rfProbe) throw new Error(`${core.name} has an RF probe frame. Remove it first (RF Probe Frame → Remove), then place the core in the harness.`);
  const rules = deriveRules(pdk);
  // A core composed in rows of blocks (maxWidth, blockRows, a macro): its pins are on its N and S edges only.
  const onNs = (q: LayoutPin) => q.y1 <= core.bbox.y1 + 2 * rules.lambda || q.y2 >= core.bbox.y2 - 2 * rules.lambda;
  const blockCore = (core.refs?.length ?? 0) > 0 && !core.devices.length && core.pins.length > 0 && core.pins.every(onNs);
  const grid = pdk.layout?.grid && pdk.layout.grid > 0 ? pdk.layout.grid : 5;
  const snap = (v: number) => Math.round(v / grid) * grid;
  const die = boxOf(h.die);
  const H = h.route.horizontal, V = h.route.vertical;
  if (!isLayer(H) || !isLayer(V)) throw new Error(`The harness's routing layers (${H}, ${V}) are not layout layers. Fix layout.harnesses.${opts.harness}.route in the package.`);
  const notes: string[] = [];
  // A pin drawn at several places is wired at the first.
  const pinDecl = new Map([...h.pins].reverse().map((p) => [p.name, p]));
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
  // Supplies the frame hands over on pins of its own: each is wired like a signal, at the place
  // nearest the wired signal pins (the first place when none is wired).
  const centre = (p: { box: [number, number, number, number] }) => ({ x: (p.box[0] + p.box[2]) / 2, y: (p.box[1] + p.box[3]) / 2 });
  const middle = usedPins.length ? { x: usedPins.reduce((a, p) => a + centre(p).x, 0) / usedPins.length, y: usedPins.reduce((a, p) => a + centre(p).y, 0) / usedPins.length } : null;
  const framed = h.stripes ? [] : Object.entries(power).filter(([name]) => pinDecl.has(name)).map(([name, net]) => {
    const places = h.pins.filter((p) => p.name === name);
    const pin = middle ? places.reduce((a, b) => (Math.hypot(centre(b).x - middle.x, centre(b).y - middle.y) < Math.hypot(centre(a).x - middle.x, centre(a).y - middle.y) ? b : a)) : places[0];
    if (!isLayer(pin.layer)) throw new Error(`The ${h.label}'s pin ${name} is on "${pin.layer}", which is not a layout layer. Fix the pin in the package.`);
    return { name, net, pin };
  });
  const framedNames = new Set(framed.map((f) => f.name));
  /** Frame pin -> the core net wired to it: the signals, and the supplies wired to pins of the frame. */
  const wiredTo: Record<string, string> = { ...opts.connections, ...Object.fromEntries(framed.map((f) => [f.name, f.net])) };
  const depth = Math.max(0, ...framePins(h).map((p) => {
    const b = p.pin;
    const s = sideOf(b, die);
    return s === "S" ? b.y2 - die.y1 : s === "N" ? die.y2 - b.y1 : s === "W" ? b.x2 - die.x1 : s === "E" ? die.x2 - b.x1 : 0;
  }));
  // The supply stripes the shuttle requires (the package's `stripes`), each wired to the core's
  // supply pin through a track of its own, and the frame pins the shuttle wants tied off.
  const st = h.stripes;
  const powerOut = Object.entries(power);
  if (st && (!isLayer(st.layer) || st.layer !== V)) throw new Error(`The ${h.label}'s stripes are on ${st.layer}, which is not its vertical routing layer ${V}. Fix layout.harnesses.${opts.harness}.stripes in the package.`);
  const striped = st ? powerOut : [];
  const tieNet = h.tie && opts.tie !== false && striped.some(([n]) => n === h.tie!.net) ? h.tie.net : undefined;
  const tied = tieNet ? h.pins.filter((p) => h.tie!.pins.some((pre) => p.name.startsWith(pre)) && !opts.connections[p.name] && isLayer(p.layer)) : [];
  for (const p of tied) if (!["S", "N"].includes(sideOf(boxOf(p.box), die) ?? "")) throw new Error(`The ${h.label}'s pin ${p.name} is to be tied to ${tieNet} but is not on the area's north or south edge. Fix layout.harnesses.${opts.harness}.tie in the package.`);
  const channel = h.route.margin + (usedPins.length + framed.length + striped.length + 1) * pitch;
  // Unless placed, the core sits as near its pins as the routing allows (short wires keep the
  // antenna ratio of a gate wired to a pin low): beside the edge most of them are on, centred on them.
  const cw = cb.x2 - cb.x1, ch = cb.y2 - cb.y1;
  const room0 = depth + channel;
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  // The signal pins decide where (a supply's wire may be long); the frame's supply pins when no signal is wired.
  const anchors = usedPins.length ? usedPins : framed.map((f) => f.pin);
  const sides = anchors.map((p) => sideOf(boxOf(p.box), die));
  const count = (k: PadSide) => sides.filter((x) => x === k).length;
  const near = (["S", "N", "W", "E"] as PadSide[]).sort((a, b) => count(b) - count(a))[0];
  const mid = (axis: "x" | "y") => (anchors.length ? anchors.reduce((a, p) => a + (axis === "x" ? p.box[0] + p.box[2] : p.box[1] + p.box[3]) / 2, 0) / anchors.length : axis === "x" ? (die.x1 + die.x2) / 2 : (die.y1 + die.y2) / 2);
  let ax = (die.x1 + die.x2 - cw) / 2, ay = (die.y1 + die.y2 - ch) / 2;
  if (anchors.length && count(near)) {
    if (near === "S" || near === "N") {
      ax = clamp(mid("x") - cw / 2, die.x1 + room0, die.x2 - room0 - cw);
      ay = near === "S" ? die.y1 + room0 : die.y2 - room0 - ch;
    } else {
      ay = clamp(mid("y") - ch / 2, die.y1 + room0, die.y2 - room0 - ch);
      ax = near === "W" ? die.x1 + room0 : die.x2 - room0 - cw;
    }
  }
  // The core as drawn, or flipped top to bottom when only that lets every wired pin reach its core
  // pin: a generated core has no pin on its S edge, so a pin reached from the N side alone (the
  // middle of a symmetric floorplan) cannot face a frame pin on the area's south edge.
  const opposite: Record<PadSide, PadSide> = { S: "N", N: "S", E: "W", W: "E" };
  const drawn = pinApproaches(core, trackW);
  const flipSide = (s: PadSide): PadSide => (s === "N" ? "S" : s === "S" ? "N" : s);
  const wiredSides = [...Object.entries(opts.connections).map(([pin, net]) => ({ net, side: sideOf(boxOf(pinDecl.get(pin)!.box), die) })), ...framed.map((f) => ({ net: f.net, side: sideOf(boxOf(f.pin.box), die) }))];
  const stuck = (flip: boolean) => wiredSides.filter(({ net, side }) => side && !(drawn.get(net) ?? []).some((s) => (flip ? flipSide(s) : s) !== opposite[side])).length;
  const flip = stuck(false) > 0 && stuck(true) === 0;
  const approaches = flip ? new Map([...drawn].map(([n, ss]) => [n, ss.map(flipSide)])) : drawn;
  if (flip) notes.push(`The core is placed flipped top to bottom, since only that way can every wired pin of the ${h.label} reach its core pin.`);
  const x0 = opts.at ? snap(opts.at.x - cb.x1) : Math.ceil(ax / grid) * grid - cb.x1;
  // Flipped, the core's top edge (cb.y2) lands at the bottom of its place.
  const y0 = (opts.at ? snap(opts.at.y) : Math.ceil(ay / grid) * grid) + (flip ? cb.y2 : -cb.y1);
  const nets: Record<string, string> = Object.fromEntries(core.ports.map((p) => [p, p]));
  for (const [pin, net] of Object.entries(opts.connections)) nets[net] = pin;
  for (const [name, net] of Object.entries(power)) nets[net] = name;
  const coreRef: LayoutRef = { id: "CORE", cell: core.name, x: x0, y: y0, rot: 0, ...(flip ? { mirror: true } : {}), nets };
  const coreBox = refBoxOf(coreRef, cb);
  const room = depth + channel;
  if (coreBox.x1 < die.x1 + room || coreBox.y1 < die.y1 + room || coreBox.x2 > die.x2 - room || coreBox.y2 > die.y2 - room) {
    const needW = cb.x2 - cb.x1 + 2 * room, needH = cb.y2 - cb.y1 + 2 * room;
    const maxW = die.x2 - die.x1 - 2 * room, maxH = die.y2 - die.y1 - 2 * room;
    // Too wide but small enough: the same core folded into rows fits (a strip of blocks or devices).
    const fold = cb.x2 - cb.x1 > maxW && cb.y2 - cb.y1 < maxH && (cb.x2 - cb.x1) * (cb.y2 - cb.y1) <= 0.6 * maxW * maxH;
    const how = fold ? `It is too wide, not too big: generate it in rows no wider than ${um(maxW)} (a cell of blocks: maxWidthUm ${Math.floor(maxW / 1000)} or blockRows, or move its blocks into rows by hand; a cell of devices: floorplan 2d-rows), then place it again.` : `${opts.at ? "Move the core towards the middle, or l" : "L"}ay the core out smaller, then place it again.`;
    throw new Error(`The core (${um(cb.x2 - cb.x1)} × ${um(cb.y2 - cb.y1)}) ${opts.at ? "placed there leaves" : "leaves"} too little room in the ${h.label} (${um(die.x2 - die.x1)} × ${um(die.y2 - die.y1)}) for the wiring to its pins: it needs ${um(room)} on every side${needW > die.x2 - die.x1 || needH > die.y2 - die.y1 ? `, so the core must be at most ${um(maxW)} × ${um(maxH)}` : ""}. ${how}`);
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
  for (const f of framed) {
    const b = boxOf(f.pin.box);
    const side = sideOf(b, die);
    if (!side) throw new Error(`The ${h.label}'s supply pin ${f.name} is not on the area's edge, so the router cannot reach it. Wire it by hand.`);
    const cp = core.pins.find((q) => q.net === f.net)!;
    hookups.push({ net: f.name, side, pin: b, layer: f.pin.layer as LayerName, what: `supply pin ${f.name}`, core: { ...cp, ...refBoxOf(coreRef, cp), net: f.name }, band: side });
  }
  for (const k of hookups) {
    const net = wiredTo[k.net];
    const sides = approaches.get(net) ?? [];
    const side = sides.find((s) => s !== opposite[k.side]);
    if (!side) {
      throw new Error(sides.length
        ? `${k.what} is on the ${PAD_SIDE_NAMES[k.side]} edge, and the core's ${net} pin can only be reached from the ${PAD_SIDE_NAMES[sides[0]]} side. Wire ${net} to a pin on another edge, or ${pinEdgeFix(net, k.side, blockCore)}, then place it again.`
        : `The core's ${net} pin cannot be reached from outside the core: every straight way out on its ${layerLabel(k.core.layer, pdk)} crosses other nets. Move the pin to the core's edge: ${pinEdgeFix(net, k.side, blockCore)}, then place it again.`);
    }
    k.band = side;
  }

  // Stripes: beside the core's wiring channel (left of it, else right), clear of every frame pin
  // whose wiring comes into the area, one per supply, joined to the core's supply pin on a track.
  const stripes: { net: string; x1: number; x2: number; hook: Hookup }[] = [];
  if (st && striped.length) {
    const space = Math.max(rules.minSpacing[V] ?? 0, h.route.spacing);
    const busy = [...usedPins, ...tied].map((p) => boxOf(p.box)).filter((b) => sideOf(b, die) === "S" || sideOf(b, die) === "N").map((b) => ({ x1: b.x1 - trackW - space, x2: b.x2 + trackW + space }));
    const zone = { x1: coreBox.x1 - channel, x2: coreBox.x2 + channel };
    const clear = (x1: number, x2: number) => x1 >= die.x1 + space && x2 <= die.x2 - space && !busy.some((c) => x1 < c.x2 && c.x1 < x2) && (x2 + space <= zone.x1 || x1 - space >= zone.x2);
    const place = (dir: -1 | 1): number[] | null => {
      const xs: number[] = [];
      let x = dir < 0 ? Math.floor((zone.x1 - space - st.width) / grid) * grid : Math.ceil((zone.x2 + space) / grid) * grid;
      while (xs.length < striped.length) {
        if (x < die.x1 || x + st.width > die.x2) return null;
        if (clear(x, x + st.width) && xs.every((o) => x + st.width + st.spacing <= o || o + st.width + st.spacing <= x)) {
          xs.push(x);
          x += dir * (st.width + st.spacing);
        } else x += dir * grid;
      }
      return xs;
    };
    const xs = place(-1) ?? place(1);
    if (!xs) throw new Error(`There is no room in the ${h.label} for ${striped.length} supply stripe${striped.length > 1 ? "s" : ""} ${um(st.width)} wide beside the core, clear of the wired pins. Lay the core out smaller, or wire fewer pins, then place it again.`);
    striped.forEach(([name, net], i) => {
      const cps = core.pins.filter((q) => q.net === net);
      const cp = cps.find((q) => (approaches.get(net) ?? []).length) ?? cps[0];
      const band = (approaches.get(net) ?? [])[0];
      if (!band) throw new Error(`The core's ${net} pin cannot be reached from outside the core to join the ${name} stripe: every straight way out crosses other nets. Move the pin to the core's edge (${pinEdgeFix(net, "N", blockCore)}), then place it again.`);
      const side: PadSide = band === "N" ? "N" : "S";
      const x1 = xs[i], x2 = x1 + st.width;
      const foot = side === "S" ? { x1, x2, y1: die.y1, y2: die.y1 + 1 } : { x1, x2, y1: die.y2 - 1, y2: die.y2 };
      const hook: Hookup = { net: name, side, pin: foot, layer: V, what: `the ${name} stripe`, core: { ...cp, ...refBoxOf(coreRef, cp), net: name }, band, direct: true };
      hookups.push(hook);
      stripes.push({ net: name, x1, x2, hook });
    });
  }
  const wires = routeHookups(hookups, { die, edge: 0, depth, coreBox, H, V, w: trackW, pitch, margin: h.route.margin, rules, grid });

  // Tie-offs: each tied pin's own metal runs in to a bus on the horizontal layer, which joins its supply's stripe.
  const tieWires: Wire[] = [];
  const reach = 3 * trackW, half = Math.floor(trackW / 2 / grid) * grid;
  const stripeTop = new Map<string, number>(), stripeBottom = new Map<string, number>();
  if (tieNet && tied.length) {
    const s0 = stripes.find((x) => x.net === tieNet)!;
    const sx = snap((s0.x1 + s0.x2) / 2);
    for (const side of ["S", "N"] as PadSide[]) {
      const mine = tied.filter((p) => sideOf(boxOf(p.box), die) === side);
      if (!mine.length) continue;
      const yb = side === "S" ? snap(die.y1 + depth + reach) : snap(die.y2 - depth - reach);
      const xsOf: number[] = [sx];
      for (const p of mine) {
        const b = boxOf(p.box);
        const px = snap(Math.min(Math.max((b.x1 + b.x2) / 2, b.x1 + half), b.x2 - (trackW - half)));
        const over = { x1: Math.max(b.x1, px - half), x2: Math.min(b.x2, px + trackW - half) };
        tieWires.push({ layer: p.layer as LayerName, net: tieNet, box: side === "S" ? { ...over, y1: b.y1, y2: yb + trackW - half } : { ...over, y1: yb - half, y2: b.y2 } });
        const added: LayoutRect[] = [];
        pushViaStack(added, px, yb, p.layer as LayerName, H, tieNet, rules, grid);
        for (const r of added) tieWires.push({ layer: r.layer, net: tieNet, box: { x1: r.x1, y1: r.y1, x2: r.x2, y2: r.y2 } });
        xsOf.push(px);
      }
      tieWires.push({ layer: H, net: tieNet, box: { x1: Math.min(...xsOf) - half, x2: Math.max(...xsOf) + trackW - half, y1: yb - half, y2: yb + trackW - half } });
      const added: LayoutRect[] = [];
      pushViaStack(added, sx, yb, H, V, tieNet, rules, grid);
      for (const r of added) tieWires.push({ layer: r.layer, net: tieNet, box: { x1: r.x1, y1: r.y1, x2: r.x2, y2: r.y2 } });
      if (side === "N") stripeTop.set(tieNet, yb + trackW - half);
      else stripeBottom.set(tieNet, yb - half);
    }
  }

  // The stripes' metal: from `inset` off each edge, or further out to take in their track and tie bus.
  const stripeWires: Wire[] = [];
  const stripeRecs: NonNullable<HarnessPlacement["stripes"]> = [];
  for (const s of stripes) {
    const own = [...wires, ...tieWires].filter((x) => x.net === s.net && x.layer === V && x.box.x1 >= s.x1 && x.box.x2 <= s.x2);
    const y1 = Math.min(die.y1 + st!.inset, stripeBottom.get(s.net) ?? Infinity, ...own.map((x) => x.box.y1));
    const y2 = Math.max(die.y2 - st!.inset, stripeTop.get(s.net) ?? -Infinity, ...own.map((x) => x.box.y2));
    const floor = depth + (rules.minSpacing[V] ?? 0);
    if (y1 < die.y1 + floor || y2 > die.y2 - floor) throw new Error(`The ${s.net} stripe would come within ${um(floor)} of the area's edge, where the frame's pins are. Lay the core out smaller or move it towards the middle, then place it again.`);
    const box = { x1: s.x1, x2: s.x2, y1: snap(y1), y2: snap(y2) };
    stripeWires.push({ layer: V, net: s.net, box });
    stripeRecs.push({ net: s.net, layer: V, box });
  }

  // The frame's pins are metal of their own nets (a tied pin's is its supply's): the wiring keeps its spacing from the others.
  const tiedSet = new Set(tied.map((p) => p.name));
  // Drawn as the shuttle's own empty layout draws them (`framePins`): the metal may reach past the outline beyond the pin rectangle.
  const pinWires: (Wire & { name: string; pin: Box })[] = framePins(h).filter((p) => isLayer(p.layer)).map((p) => ({ layer: p.layer as LayerName, box: p.metal, pin: p.pin, net: tiedSet.has(p.name) ? tieNet! : p.name, name: p.name }));
  checkRouteWires([...wires, ...tieWires, ...stripeWires, ...pinWires.filter((p) => !wiredTo[p.name])], core, coreRef, coreBox, rules, `the ${h.label}'s pin`);

  // The top cell.
  const shapes: LayoutRect[] = [
    ...[...wires, ...tieWires, ...stripeWires].map((x) => ({ id: newShapeId("hw"), layer: x.layer, ...x.box, net: x.net, role: "route" as const })),
    ...pinWires.map((x) => ({ id: newShapeId("hp"), layer: x.layer, ...x.box, net: x.net, role: "route" as const })),
    { id: newShapeId("b"), layer: "BOUNDARY", ...die, role: "cell" },
  ];
  const pins: LayoutPin[] = pinWires.map((x) => ({ name: x.name, net: x.net, layer: x.layer, ...x.pin }));
  // A tied pin keeps its pin shape (the shuttle finds its port there) but no text: a second name
  // on the supply's net would make the decks see two ports joined.
  const labels: LayoutLabel[] = pinWires.filter((x) => !tiedSet.has(x.name)).map((x) => ({ text: x.name, layer: x.layer, x: snap((x.pin.x1 + x.pin.x2) / 2), y: snap((x.pin.y1 + x.pin.y2) / 2) }));
  if (stripeRecs.length) {
    // The stripes are the supplies' pins.
    for (const r of stripeRecs) {
      pins.push({ name: r.net, net: r.net, layer: r.layer, ...r.box });
      labels.push({ text: r.net, layer: r.layer, x: snap((r.box.x1 + r.box.x2) / 2), y: snap((r.box.y1 + r.box.y2) / 2) });
    }
  } else {
    // Supplies the frame has no pin for: the core's own supply pins, under the template's names.
    for (const [name, net] of powerOut.filter(([n]) => !framedNames.has(n))) {
      for (const p of core.pins.filter((q) => q.net === net)) {
        const b = refBoxOf(coreRef, p);
        pins.push({ name, net: name, layer: p.layer, ...b });
      }
    }
  }
  const unwired = [...new Set(h.pins.filter((p) => !wiredTo[p.name] && !tiedSet.has(p.name)).map((p) => p.name))];
  notes.push(`Pin frame and outline from ${h.source.file} (${h.source.url}); setup downloads that file with its hash pinned and checks this frame against it.`);
  if (tied.length) notes.push(`${tied.length} unwired pin${tied.length === 1 ? " is" : "s are"} tied to ${tieNet} as the shuttle asks (${h.tie!.pins.join(", ")}...; ${h.tie!.source}).`);
  if (unwired.length) notes.push(`${unwired.length} pin${unwired.length === 1 ? " is" : "s are"} drawn but not wired (${unwired.slice(0, 8).join(", ")}${unwired.length > 8 ? ", ..." : ""}); the shuttle leaves them unconnected.`);
  if (stripeRecs.length) {
    notes.push(`${stripeRecs.map((r) => `${r.net}: a ${um(r.box.x2 - r.box.x1)} stripe on ${layerLabel(r.layer, pdk)} at x = ${um(r.box.x1)}–${um(r.box.x2)}, y = ${um(r.box.y1)}–${um(r.box.y2)}, wired to the core's ${power[r.net]} pin`).join("; ")} (${st!.source}).`);
  } else if (h.power.length) {
    const loose = powerOut.filter(([n]) => !framedNames.has(n));
    const onFrame = h.power.filter((p) => pinDecl.has(p.net)).map((p) => p.net);
    if (framed.length) notes.push(`${framed.map((f) => `${f.net} is wired to the frame's ${f.name} pin near (${um(f.pin.box[0])}, ${um(f.pin.box[1])})`).join("; ")}, on a ${um(trackW)} wire like a signal's. Widen or strap ${framed.length === 1 ? "that wire" : "those wires"} for the current the design draws before submitting.`);
    if (loose.length) notes.push(`${loose.map(([n, c]) => `${c} is brought out as ${n}`).join("; ")}, on the core's own rail pins. The package declares no supply stripes for this area: draw the ones the shuttle asks for (layer, width, place) before submitting.`);
    else if (!framed.length) notes.push(onFrame.length ? `No supply is wired. The frame hands the supplies over on its own pins (${onFrame.join(", ")}): wire the core's supply and ground to them (the power option), then place it again.` : `The template names ${h.power.map((p) => p.net).join(" and ")} with no geometry: bring the core's supply and ground out under those names (the power option)${st ? " and the stripes are drawn" : " and draw the stripes the shuttle asks for"}.`);
  }
  for (const r of h.requirements) notes.push(r);
  // The name the shuttle fixes, else its own form of the top cell's name when the package declares one (`tt_um_<core>`).
  const prefix = h.submission?.topPrefix;
  const name = (opts.name ?? h.top ?? (prefix ? `${prefix}${core.name.startsWith(prefix) ? core.name.slice(prefix.length) : core.name}` : `${core.name}_${opts.harness}`)).replace(/[^A-Za-z0-9_$]/g, "_");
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
    harness: { id: opts.harness, label: h.label, die, core: coreRef.id, connections: { ...opts.connections }, power: { ...power }, ...(stripeRecs.length ? { stripes: stripeRecs } : {}), ...(tied.length ? { tied: tied.map((p) => p.name) } : {}) },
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
 * How to bring a core pin out toward a frame pin on `side`. The generator draws a core of devices'
 * pins on the W, E and (in one row) N edges, never on S, so an S frame pin is reached from W or E;
 * a core composed in rows of blocks has its pins on the N and S edges only, so a W or E frame pin
 * is reached from whichever of those the router finds a way from.
 */
function pinEdgeFix(net: string, side: string, blocks: boolean): string {
  const ask = (edge: string, note = "") => `regenerate the core with ${net} on its ${edge} edge (pinEdges {"${net}": "${edge.split(" ")[0]}"} in generate_and_verify_layout${note})`;
  if (blocks) return side === "N" || side === "S" ? ask(side) : ask("S or N", "; a core composed in rows of blocks has pins on those edges only");
  if (side === "W" || side === "E") return ask(side);
  if (side === "N") return ask("N", "; in the two-row floorplan use W or E");
  return ask("W or E", "; the generator draws no pin on the S edge");
}

/**
 * The name the harnessed top cell gives the circuit's ground (the harness supply it is brought
 * out as, such as VGND); the circuit's own ground name without a harness or when none maps it.
 */
export function harnessGroundName(circuit: Circuit, layout: LayoutCell): string {
  const hp = layout.harness;
  if (!hp) return circuit.ground;
  const hit = Object.entries(hp.power).find(([, net]) => net === circuit.ground) ?? Object.entries(hp.power).find(([, net]) => net === "0");
  return hit ? hit[0] : circuit.ground;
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
  // Inside a block only the supplies are the harness's (a block reaches them by their global
  // names); its own nets keep theirs, even when one is called like a wired net of the cell.
  const globals = new Set(circuit.globals ?? []);
  const supply = (n: string) => (n === "0" || n === circuit.ground || globals.has(n) ? r(n) : n);
  type Inst = Circuit["instances"][number];
  const renamed = <T extends Inst>(list: readonly T[], f: (n: string) => string): T[] =>
    list.map((i) => ("nets" in i && Array.isArray(i.nets) ? { ...i, nets: i.nets.map(f) } : "conn" in i ? { ...i, conn: Object.fromEntries(Object.entries(i.conn).map(([k, v]) => [k, f(v)])) } : i)) as T[];
  const supplies = [...globals, circuit.ground].filter((n) => map.has(n)).map(r);
  return {
    ...circuit,
    // The ground keeps its simulator name: a netlist writes the ground as node 0, and the decks
    // must see the harness's own name for it instead.
    ground: circuit.ground,
    instances: renamed(circuit.instances, r),
    ...(circuit.subcircuits ? { subcircuits: circuit.subcircuits.map((s) => ({ ...s, instances: renamed(s.instances, supply) })) } : {}),
    // The supplies under their new names stay global, so opening the blocks keeps them one net.
    ...(supplies.length || circuit.globals ? { globals: [...new Set([...(circuit.globals ?? []).map(r), ...supplies])] } : {}),
    ...(circuit.ports ? { ports: circuit.ports.map(r) } : {}),
  };
}

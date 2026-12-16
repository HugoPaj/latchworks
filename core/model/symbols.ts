// Symbol geometry (pins, bounding box, label places) for every kind of part. Pure: the
// canvas drawing of the symbols is app/src/model/symbols-draw.ts.

import { deviceSummary, type DeviceKind, type Pdk, type PdkDevice, type PinRole } from "../pdk.ts";
import { parseVerilog } from "../verilog.ts";
import { eng } from "../format.ts";
import { evalExpr } from "../expr.ts";
import { evalParamExpr, resolveDesignVars } from "../subckt.ts";
import { sparamPorts } from "./sparam.ts";
import { deviceSymbol } from "./pdk-symbol.ts";
import { fallbackPorts, orderPorts, portSourceOf, PORT_SOURCE_LABEL, type PortSource } from "./cell-views.ts";
import type { Cell, CustomSymbol, Part, PinDir, Project, SymbolPreset, SymbolShape, Wave } from "./types.ts";

/** Value of an ideal resistor (ohm), capacitor (farad) or inductor (henry) that has none set yet. */
export const PASSIVE_DEFAULT = { res: 1e3, cap: 1e-12, ind: 1e-9 } as const;

export const DEFAULT_VERILOG = `module logic_gate(
  input a,
  input b,
  output y
);
  assign y = ~(a & b);
endmodule`;

export interface Env {
  pdk: Pdk;
  project: Project;
}

export interface Pin {
  name: string;
  x: number;
  y: number;
}

export interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface Port {
  name: string;
  dir: PinDir;
}

/**
 * Pins of a cell when used as a block: inputs, outputs, inouts, power, then ground. They come
 * from the schematic's pin parts; a cell without any (layout-only, behavioural-only or
 * SPICE-only) takes them from its layout's pins, else its Verilog module, else its `.subckt`
 * (core/model/cell-views.ts `portSourceOf`).
 */
export function cellPorts(cell: Cell): Port[] {
  const seen = new Set<string>();
  const pins = cell.parts
    .filter((p) => p.kind === "pin" && p.name)
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .filter((p) => (seen.has(p.name) ? false : (seen.add(p.name), true)));
  if (!pins.length) return orderPorts(fallbackPorts(cell));
  return orderPorts(pins.map((p) => ({ name: p.name, dir: p.dir ?? "in" })));
}

/** Where each side of a symbol takes its ports from. */
export type PinSide = "left" | "right" | "top" | "bottom";

/** Ready-made pin arrangements for a symbol. */
export type PinArrangement = "standard" | "left-right" | "top-bottom";

export const PIN_ARRANGEMENTS: { id: PinArrangement; label: string; hint: string }[] = [
  { id: "standard", label: "Standard", hint: "Inputs left, outputs right, power top, ground bottom" },
  { id: "left-right", label: "All left / right", hint: "Inputs, power and ground left; outputs right" },
  { id: "top-bottom", label: "Inputs top / outputs bottom", hint: "Inputs and power on top; outputs and ground at the bottom" },
];

/** The side a port goes on in an arrangement. */
export function arrangementSide(arrangement: PinArrangement, dir: PinDir): PinSide {
  if (arrangement === "left-right") return dir === "out" || dir === "inout" ? "right" : "left";
  if (arrangement === "top-bottom") return dir === "in" || dir === "power" ? "top" : "bottom";
  return dir === "in" ? "left" : dir === "out" || dir === "inout" ? "right" : dir === "power" ? "top" : "bottom";
}

/** The side a pin sits on, from where it is against the body. */
export function pinSideOf(pin: { x: number; y: number }, halfW: number, halfH: number): PinSide {
  if (pin.x < -halfW) return "left";
  if (pin.x > halfW) return "right";
  return pin.y < 0 ? "top" : "bottom";
}

const spread = (n: number, pitch = 20) => Array.from({ length: n }, (_, i) => Math.round(((i - (n - 1) / 2) * pitch) / 10) * 10 || 0);

/**
 * Places every port of `ports` on the side `sideOf` gives it, evenly along that side, on a box
 * sized to hold them (a preset's outline assumes the standard sides, so it becomes a box).
 */
export function arrangeSymbolPins(ports: Port[], sideOf: (p: Port) => PinSide): CustomSymbol {
  const sides: Record<PinSide, Port[]> = { left: [], right: [], top: [], bottom: [] };
  for (const p of ports) sides[sideOf(p)].push(p);
  const rows = Math.max(sides.left.length, sides.right.length, 1);
  const cols = Math.max(sides.top.length, sides.bottom.length, 0);
  const halfH = rows * 10 + 10;
  const halfW = Math.max(BLOCK_HALF_W, Math.ceil((cols * 20) / 2 / 10) * 10 + 10);
  const pins = [
    ...sides.left.map((p, i) => ({ name: p.name, x: -halfW - 20, y: spread(sides.left.length)[i] })),
    ...sides.right.map((p, i) => ({ name: p.name, x: halfW + 20, y: spread(sides.right.length)[i] })),
    ...sides.top.map((p, i) => ({ name: p.name, x: spread(sides.top.length)[i], y: -halfH - 20 })),
    ...sides.bottom.map((p, i) => ({ name: p.name, x: spread(sides.bottom.length)[i], y: halfH + 20 })),
  ];
  return { preset: "rect", halfW, halfH, pins, shapes: [{ type: "rect", x: -halfW, y: -halfH, w: halfW * 2, h: halfH * 2 }] };
}

/** A symbol with its pins arranged by a ready-made arrangement. */
export function arrangeSymbol(ports: Port[], arrangement: PinArrangement): CustomSymbol {
  // An inout goes where its name puts it, as on the presets (`presetSides`).
  const { left } = presetSides(ports);
  const dirOf = (p: Port): PinDir => (p.dir !== "inout" ? p.dir : left.includes(p) ? "in" : "out");
  return arrangeSymbolPins(ports, (p) => arrangementSide(arrangement, dirOf(p)));
}

/** Moves one pin to another side, keeping the other pins where their side is now. */
export function movePinToSide(sym: CustomSymbol, ports: Port[], name: string, side: PinSide): CustomSymbol {
  const layout = blockLayout({ id: "", name: "", parts: [], wires: [], sim: {} as Cell["sim"], symbol: sym, views: [] } as Cell, ports);
  const current = new Map(layout.pins.map((p) => [p.name, pinSideOf(p, sym.halfW, sym.halfH)]));
  return arrangeSymbolPins(ports, (p) => (p.name === name ? side : current.get(p.name) ?? arrangementSide("standard", p.dir)));
}

/** Pin overrides of a symbol whose port no longer exists in the cell. */
export function stalePinOverrides(sym: CustomSymbol | undefined, ports: Port[]): string[] {
  if (!sym) return [];
  const names = new Set(ports.map((p) => p.name));
  return sym.pins.filter((p) => !names.has(p.name)).map((p) => p.name);
}

/** The symbol without pin overrides for ports the cell no longer has (the same object when there are none). */
export function pruneStalePins(sym: CustomSymbol, ports: Port[]): CustomSymbol {
  const names = new Set(ports.map((p) => p.name));
  return sym.pins.every((p) => names.has(p.name)) ? sym : { ...sym, pins: sym.pins.filter((p) => names.has(p.name)) };
}

/** How a symbol's pins line up with the cell's ports. */
export interface SymbolPortSync {
  ports: number;
  source: PortSource;
  /** Ports placed where the symbol says. */
  placed: number;
  /** Ports at their automatic place (no override). */
  auto: number;
  stale: string[];
}

export function symbolPortSync(cell: Cell, sym: CustomSymbol | undefined = cell.symbol): SymbolPortSync {
  const ports = cellPorts(cell);
  const overridden = new Set(sym?.pins.map((p) => p.name) ?? []);
  const placed = ports.filter((p) => overridden.has(p.name)).length;
  return { ports: ports.length, source: portSourceOf(cell), placed, auto: ports.length - placed, stale: stalePinOverrides(sym, ports) };
}

/** One line on where the ports come from and how the symbol matches them. */
export function describePortSync(s: SymbolPortSync): string {
  if (!s.ports) return "No ports yet: place pins in the schematic, add pins to the layout, or add a Verilog or SPICE view.";
  const from = `${s.ports} port${s.ports === 1 ? "" : "s"} from the ${PORT_SOURCE_LABEL[s.source]}`;
  const auto = s.auto ? `, ${s.auto} placed automatically` : "";
  const stale = s.stale.length ? `; ${s.stale.length} pin${s.stale.length === 1 ? "" : "s"} no longer in the cell (${s.stale.join(", ")})` : "";
  return `${from}${auto}${stale}.`;
}

export const BLOCK_HALF_W = 40;
const BLOCK_PIN_X = 60;

/** Builds a ready-made CustomSymbol from a preset shape and the cell's current ports. */
/** Signal names that read as inputs (left side) or outputs (right side) when a port has no direction of its own. */
const INPUT_NAME = /^(in|inp|inn|in[_-]?[a-z0-9]+|v?i[pnm]|vin\w*|\w*[_-]in|[abcd]\d*|clk\w*|en\w*|rst\w*|reset\w*|sel\w*|s\d+|[iv]bias\w*|[iv]ref\w*)$/i;
const OUTPUT_NAME = /^(out\w*|vout\w*|o[pn]|\w*[_-]out|y\d*|z\d*|q|qb|qn)$/i;
/** A multiplexer's select lines, which a MUX symbol takes along its bottom edge. */
const SELECT_NAME = /^(s\d*|sel\w*)$/i;

/**
 * The left (input) and right (output) side of a preset. An inout port (a layout pin or a
 * bidirectional schematic pin has no direction) goes by its name: in-like names left, out-like
 * names right, and the rest split so the two sides come out even, in their listing order.
 */
export function presetSides(ports: Port[]): { left: Port[]; right: Port[] } {
  const base = (p: Port) => p.name.replace(/\[.*$/, "");
  const left = ports.filter((p) => p.dir === "in" || (p.dir === "inout" && INPUT_NAME.test(base(p))));
  const right = ports.filter((p) => p.dir === "out" || (p.dir === "inout" && !INPUT_NAME.test(base(p)) && OUTPUT_NAME.test(base(p))));
  const loose = ports.filter((p) => p.dir === "inout" && !left.includes(p) && !right.includes(p));
  const k = Math.max(0, Math.min(loose.length, Math.ceil((right.length + loose.length - left.length) / 2)));
  const onLeft = new Set([...left, ...loose.slice(0, k)]);
  // Each side in the ports' listing order.
  return { left: ports.filter((p) => onLeft.has(p)), right: ports.filter((p) => (p.dir === "out" || p.dir === "inout") && !onLeft.has(p)) };
}

export function buildSymbolPreset(preset: SymbolPreset, ports: Port[]): CustomSymbol {
  const sides = presetSides(ports);
  // A MUX takes its select lines on the bottom edge, when it has data inputs besides them.
  const selects = preset === "mux" ? sides.left.filter((p) => SELECT_NAME.test(p.name)) : [];
  const ins = selects.length < sides.left.length ? sides.left.filter((p) => !selects.includes(p)) : sides.left;
  const outs = sides.right;
  const pwrs = ports.filter((p) => p.dir === "power");
  const gnds = ports.filter((p) => p.dir === "ground");
  const ys = (n: number) => Array.from({ length: n }, (_, i) => Math.round(((i - (n - 1) / 2) * 20) / 10) * 10);
  const xs = (n: number) => Array.from({ length: n }, (_, i) => Math.round(((i - (n - 1) / 2) * 20) / 10) * 10);

  // Pins sit 20 apart along a side, so a side of n pins spans (n - 1) * 20.
  const rows = Math.max(ins.length, outs.length, 1);
  const span = (rows - 1) * 10;

  if (preset === "opamp" || preset === "buffer" || preset === "inverter") {
    // Tall enough that every side pin meets the triangle, not only the ones near its middle.
    const halfH = Math.max(30, span + 20);
    const outYs = ys(outs.length);
    // How far out the right-hand pins reach above (sign -1) or below (+1) the apex.
    const reachOf = (sign: number) => Math.max(0, ...outYs.filter((y) => sign * y > 0).map(Math.abs));
    // The supply pins stand on the sloped edges behind every right-hand lead, so no lead crosses
    // another: from the back corner to 10 short of where the outermost right lead meets the edge.
    const room = (halfW: number, sign: number) => {
      const edge = halfW * (1 - (2 * reachOf(sign)) / halfH);
      return { lo: -halfW + 10, hi: Math.floor((edge - 10) / 10) * 10 };
    };
    let halfW = 30;
    const fits = (n: number, sign: number) => !n || room(halfW, sign).hi - room(halfW, sign).lo >= (n - 1) * 20;
    while (!(fits(pwrs.length, -1) && fits(gnds.length, 1))) halfW += 10;
    const supplyXs = (n: number, sign: number) => {
      const { lo, hi } = room(halfW, sign);
      const centre = Math.max(lo + (n - 1) * 10, Math.min(hi - (n - 1) * 10, 0));
      return xs(n).map((x) => x + Math.round(centre / 10) * 10);
    };
    const shapes: SymbolShape[] = [
      { type: "polygon", points: [[-halfW, -halfH], [halfW, 0], [-halfW, halfH]] },
    ];
    if (preset === "opamp") {
      // "+" and "−" beside the inputs they name: the pair whose names say so (inp/inn, vplus/vminus),
      // else the two inputs of a two-input cell; none when no input reads as either.
      const inYs = ys(ins.length);
      let plus = ins.findIndex((p) => /(p|plus|pos|\+)$/i.test(p.name));
      let minus = ins.findIndex((p, i) => i !== plus && /(n|minus|neg|-)$/i.test(p.name));
      if ((plus < 0 || minus < 0) && ins.length === 2) [plus, minus] = [0, 1];
      if (plus >= 0 && minus >= 0) {
        shapes.push({ type: "text", x: -halfW + 9, y: inYs[plus], text: "+" }, { type: "text", x: -halfW + 9, y: inYs[minus], text: "−" });
      }
    }
    // The bubble sits on the output at the apex; with none there, it would float unconnected.
    if (preset === "inverter" && ys(outs.length).includes(0)) {
      shapes.push({ type: "circle", cx: halfW + 5, cy: 0, r: 5 });
    }
    const pinOutX = preset === "inverter" ? halfW + 20 : halfW + 20;
    const pins: { name: string; x: number; y: number }[] = [
      ...ins.map((p, i) => ({ name: p.name, x: -halfW - 20, y: ys(ins.length)[i] })),
      ...outs.map((p, i) => ({ name: p.name, x: pinOutX, y: ys(outs.length)[i] })),
      ...pwrs.map((p, i) => ({ name: p.name, x: supplyXs(pwrs.length, -1)[i], y: -halfH - 10 })),
      ...gnds.map((p, i) => ({ name: p.name, x: supplyXs(gnds.length, 1)[i], y: halfH + 10 })),
    ];
    return { preset, halfW, halfH, pins, shapes };
  }

  if (preset === "mux") {
    const bottom = [...(ins === sides.left ? [] : selects), ...gnds];
    // Wide enough that the bottom (and top) pins stand on its slanted edges.
    const halfW = Math.max(30, Math.max(bottom.length, pwrs.length) * 10 + 10);
    const halfH = Math.max(rows, 2) * 10 + 10;
    const shapes: SymbolShape[] = [
      { type: "polygon", points: [[-halfW, -halfH], [halfW, -halfH + 12], [halfW, halfH - 12], [-halfW, halfH]] },
    ];
    const pins = [
      ...ins.map((p, i) => ({ name: p.name, x: -halfW - 20, y: ys(ins.length)[i] })),
      ...outs.map((p, i) => ({ name: p.name, x: halfW + 20, y: ys(outs.length)[i] })),
      ...pwrs.map((p, i) => ({ name: p.name, x: xs(pwrs.length)[i], y: -halfH - 20 })),
      ...bottom.map((p, i) => ({ name: p.name, x: xs(bottom.length)[i], y: halfH + 20 })),
    ];
    return { preset, halfW, halfH, pins, shapes };
  }

  if (preset === "circle") {
    const r = Math.max(30, span + 10, Math.max(pwrs.length, gnds.length) * 10);
    const shapes: SymbolShape[] = [{ type: "circle", cx: 0, cy: 0, r }];
    const pins = [
      ...ins.map((p, i) => ({ name: p.name, x: -r - 20, y: ys(ins.length)[i] })),
      ...outs.map((p, i) => ({ name: p.name, x: r + 20, y: ys(outs.length)[i] })),
      ...pwrs.map((p, i) => ({ name: p.name, x: xs(pwrs.length)[i], y: -r - 20 })),
      ...gnds.map((p, i) => ({ name: p.name, x: xs(gnds.length)[i], y: r + 20 })),
    ];
    return { preset, halfW: r, halfH: r, pins, shapes };
  }

  // Default rectangle preset
  const halfH = rows * 10 + 10;
  const pins = [
    ...ins.map((p, i) => ({ name: p.name, x: -BLOCK_PIN_X, y: ys(ins.length)[i] })),
    ...outs.map((p, i) => ({ name: p.name, x: BLOCK_PIN_X, y: ys(outs.length)[i] })),
    ...pwrs.map((p, i) => ({ name: p.name, x: xs(pwrs.length)[i], y: -halfH - 20 })),
    ...gnds.map((p, i) => ({ name: p.name, x: xs(gnds.length)[i], y: halfH + 20 })),
  ];
  return {
    preset: "rect",
    halfW: BLOCK_HALF_W,
    halfH,
    pins,
    shapes: [{ type: "rect", x: -BLOCK_HALF_W, y: -halfH, w: BLOCK_HALF_W * 2, h: halfH * 2 }],
  };
}

/**
 * Where a pin's lead meets the symbol's outline: straight in from the pin (horizontal from a left
 * or right pin, vertical from a top or bottom one) to the first rectangle, polygon or circle edge
 * it reaches, so a lead never runs diagonally to a corner of the bounding box. Without an outline
 * on that line, the nearest point of the bounding box.
 */
export function pinLeadEnd(pin: { x: number; y: number }, halfW: number, halfH: number, shapes: SymbolShape[] | null | undefined): { x: number; y: number } {
  const side = pinSideOf(pin, halfW, halfH);
  const across = side === "left" || side === "right";
  const at = across ? pin.y : pin.x; // the line the lead runs along
  const from = across ? pin.x : pin.y;
  const hits: number[] = [];
  for (const s of shapes ?? []) {
    if (s.type === "rect") {
      const [lo, hi] = across ? [s.y, s.y + s.h] : [s.x, s.x + s.w];
      if (at >= lo && at <= hi) hits.push(...(across ? [s.x, s.x + s.w] : [s.y, s.y + s.h]));
    } else if (s.type === "circle") {
      const d = at - (across ? s.cy : s.cx);
      if (Math.abs(d) <= s.r) {
        const half = Math.sqrt(s.r * s.r - d * d);
        const c = across ? s.cx : s.cy;
        hits.push(c - half, c + half);
      }
    } else if (s.type === "polygon") {
      for (let i = 0; i < s.points.length; i++) {
        const [ax, ay] = s.points[i];
        const [bx, by] = s.points[(i + 1) % s.points.length];
        const [a0, a1, b0, b1] = across ? [ay, ax, by, bx] : [ax, ay, bx, by];
        if (a0 === b0 || at < Math.min(a0, b0) || at > Math.max(a0, b0)) continue;
        hits.push(a1 + ((at - a0) / (b0 - a0)) * (b1 - a1));
      }
    }
  }
  const toward = side === "right" || side === "bottom" ? hits.filter((h) => h <= from) : hits.filter((h) => h >= from);
  if (toward.length) {
    const end = side === "right" || side === "bottom" ? Math.max(...toward) : Math.min(...toward);
    return across ? { x: end, y: pin.y } : { x: pin.x, y: end };
  }
  return { x: Math.max(-halfW, Math.min(halfW, pin.x)), y: Math.max(-halfH, Math.min(halfH, pin.y)) };
}

export function blockLayout(cell: Cell | undefined, known?: Port[]) {
  const ports = known ?? (cell ? cellPorts(cell) : []);
  const ins = ports.filter((p) => p.dir === "in");
  const outs = ports.filter((p) => p.dir === "out" || p.dir === "inout");
  const pwrs = ports.filter((p) => p.dir === "power");
  const gnds = ports.filter((p) => p.dir === "ground");
  const rows = Math.max(ins.length, outs.length, 1);
  const h = rows * 20 + 20;
  const ys = (n: number) => Array.from({ length: n }, (_, i) => Math.round(((i - (n - 1) / 2) * 20) / 10) * 10);
  const xs = (n: number) => Array.from({ length: n }, (_, i) => Math.round(((i - (n - 1) / 2) * 20) / 10) * 10);
  const defaultPins: Pin[] = [
    ...ins.map((p, i) => ({ name: p.name, x: -BLOCK_PIN_X, y: ys(ins.length)[i] })),
    ...outs.map((p, i) => ({ name: p.name, x: BLOCK_PIN_X, y: ys(outs.length)[i] })),
    ...pwrs.map((p, i) => ({ name: p.name, x: xs(pwrs.length)[i], y: -h / 2 - 20 })),
    ...gnds.map((p, i) => ({ name: p.name, x: xs(gnds.length)[i], y: h / 2 + 20 })),
  ];

  const sym = cell?.symbol;
  if (sym) {
    const byName = new Map(sym.pins.map((p) => [p.name, p]));
    const pins: Pin[] = defaultPins.map((dp) => {
      const custom = byName.get(dp.name);
      return custom ? { name: dp.name, x: custom.x, y: custom.y } : dp;
    });
    return { pins, h: sym.halfH * 2, halfW: sym.halfW, halfH: sym.halfH, shapes: sym.shapes, custom: true, ins, outs };
  }
  return { pins: defaultPins, h, halfW: BLOCK_HALF_W, halfH: h / 2, shapes: null as SymbolShape[] | null, custom: false, ins, outs };
}

export function extSubcktLayout(part: Part, env: Env) {
  const lib = env.project.libraries?.find((l) => l.id === part.subcktId);
  const ports = lib?.ports ?? [];
  const half = Math.ceil(ports.length / 2);
  const left = ports.slice(0, half);
  const right = ports.slice(half);
  const rows = Math.max(left.length, right.length, 1);
  const h = rows * 20 + 20;
  const ys = (n: number) => Array.from({ length: n }, (_, i) => Math.round(((i - (n - 1) / 2) * 20) / 10) * 10);
  const pins: Pin[] = [
    ...left.map((name, i) => ({ name, x: -BLOCK_PIN_X, y: ys(left.length)[i] })),
    ...right.map((name, i) => ({ name, x: BLOCK_PIN_X, y: ys(right.length)[i] })),
  ];
  return { pins, h, name: lib?.name ?? "missing .subckt" };
}

export function deviceKind(part: Part, pdk: Pdk): DeviceKind {
  return pdk.devices.find((d) => d.id === part.device)?.kind ?? "nmos";
}

/** Where each pin role sits on the symbol of each kind of device. The PDK only names the pins. */
const ROLE_AT: Record<DeviceKind, Partial<Record<PinRole, [number, number]>>> = {
  nmos: { gate: [-30, 0], drain: [0, -30], source: [0, 30], bulk: [20, 0] },
  pmos: { gate: [-30, 0], source: [0, -30], drain: [0, 30], bulk: [20, 0] },
  resistor: { plus: [0, -30], minus: [0, 30], substrate: [20, 0] },
  // A varactor's tuning terminal (its well) is the "bulk", on the left.
  capacitor: { plus: [0, -30], minus: [0, 30], substrate: [20, 0], bulk: [-20, 0] },
  // A centre-tapped coil's tap on the left, off the middle of the coil.
  inductor: { plus: [0, -30], minus: [0, 30], substrate: [20, 0], centretap: [-20, 0] },
  diode: { anode: [0, -30], cathode: [0, 30], substrate: [20, 0] },
  npn: { base: [-30, 0], collector: [0, -30], emitter: [0, 30], substrate: [20, 0] },
  pnp: { base: [-30, 0], emitter: [0, -30], collector: [0, 30], substrate: [20, 0] },
};

function devicePins(dev: PdkDevice): Pin[] {
  const out: Pin[] = [];
  for (const pin of dev.pins) {
    const at = ROLE_AT[dev.kind][pin.role];
    if (at) out.push({ name: pin.name, x: at[0], y: at[1] });
  }
  return out;
}

export const hasRole = (dev: PdkDevice | undefined, role: PinRole) => !!dev?.pins.some((p) => p.role === role);
const isTwoPin = (kind: DeviceKind) => kind === "resistor" || kind === "capacitor" || kind === "inductor" || kind === "diode";

/** Reference-name letter for each kind of device: M1, R1, C1, L1, D1, Q1. */
export const DEVICE_LETTER: Record<DeviceKind, string> = { nmos: "M", pmos: "M", resistor: "R", capacitor: "C", inductor: "L", diode: "D", npn: "Q", pnp: "Q" };

export function verilogLayout(code: string | undefined) {
  let ports: { name: string; dir: "in" | "out" }[] = [];
  let modName = "verilog";
  try {
    const parsed = parseVerilog(code ?? DEFAULT_VERILOG);
    modName = parsed.name;
    ports = parsed.ports.map((p) => ({ name: p.name, dir: p.dir }));
  } catch {
    ports = [{ name: "a", dir: "in" }, { name: "y", dir: "out" }];
  }
  const ins = ports.filter((p) => p.dir === "in");
  const outs = ports.filter((p) => p.dir === "out");
  const rows = Math.max(ins.length, outs.length, 1);
  const h = rows * 20 + 20;
  const ys = (n: number) => Array.from({ length: n }, (_, i) => Math.round(((i - (n - 1) / 2) * 20) / 10) * 10);
  const pins: Pin[] = [
    ...ins.map((p, i) => ({ name: p.name, x: -BLOCK_PIN_X, y: ys(ins.length)[i] })),
    ...outs.map((p, i) => ({ name: p.name, x: BLOCK_PIN_X, y: ys(outs.length)[i] })),
  ];
  return { pins, h, modName };
}

/** Pin x of a Touchstone block (pins sit on the box's left and right edges). */
export const SPARAM_PIN_X = 40;

/**
 * Pins p1..pN of a Touchstone S-parameter block: one port on the left; two ports p1 left and
 * p2 right; more ports split top to bottom, the first half on the left, the rest on the right.
 */
export function sparamLayout(part: Pick<Part, "ports">): { pins: Pin[]; halfH: number; left: number; right: number } {
  const n = sparamPorts(part);
  const left = n === 1 ? 1 : Math.ceil(n / 2);
  const right = n - left;
  const rows = Math.max(left, right, 1);
  const ys = (k: number) => Array.from({ length: k }, (_, i) => Math.round(((i - (k - 1) / 2) * 20) / 10) * 10);
  const pins: Pin[] = [
    ...ys(left).map((y, i) => ({ name: `p${i + 1}`, x: -SPARAM_PIN_X, y })),
    ...ys(right).map((y, i) => ({ name: `p${left + i + 1}`, x: SPARAM_PIN_X, y })),
  ];
  return { pins, halfH: Math.max(20, rows * 10 + 10), left, right };
}

/** Pins in the symbol's own coordinates. */
export function localPins(part: Part, env: Env): Pin[] {
  switch (part.kind) {
    case "device": {
      const dev = env.pdk.devices.find((d) => d.id === part.device);
      // The package's own symbol when it has one (core/model/pdk-symbol.ts), else the kind's.
      const sym = deviceSymbol(env.pdk, dev);
      if (sym) return sym.pins.map((p) => ({ ...p }));
      // A device this PDK does not have keeps the transistor outline, so its wires stay put.
      return dev ? devicePins(dev) : [{ name: "g", x: -30, y: 0 }, { name: "d", x: 0, y: -30 }, { name: "s", x: 0, y: 30 }, { name: "b", x: 20, y: 0 }];
    }
    case "vsource":
    case "isource":
    case "bsource":
    case "port":
    case "res":
    case "cap":
    case "ind":
      return [{ name: "p", x: 0, y: -30 }, { name: "n", x: 0, y: 30 }];
    case "iprobe":
      return [{ name: "p", x: -30, y: 0 }, { name: "n", x: 30, y: 0 }];
    case "vcvs":
    case "vccs":
    case "ccvs":
    case "cccs":
      return [
        { name: "cp", x: -30, y: -10 },
        { name: "cn", x: -30, y: 10 },
        { name: "p", x: 30, y: -10 },
        { name: "n", x: 30, y: 10 },
      ];
    case "vswitch":
      return [
        { name: "cp", x: -30, y: -10 },
        { name: "cn", x: -30, y: 10 },
        { name: "p", x: 20, y: -30 },
        { name: "n", x: 20, y: 30 },
      ];
    case "opamp":
      return [
        { name: "inp", x: -30, y: -10 },
        { name: "inn", x: -30, y: 10 },
        { name: "out", x: 30, y: 0 },
      ];
    case "tline":
      return [
        { name: "p1", x: -30, y: -10 },
        { name: "n1", x: -30, y: 10 },
        { name: "p2", x: 30, y: -10 },
        { name: "n2", x: 30, y: 10 },
      ];
    case "balun":
      return [
        { name: "p", x: -30, y: -10 },
        { name: "n", x: -30, y: 10 },
        { name: "dp", x: 30, y: -10 },
        { name: "dn", x: 30, y: 10 },
      ];
    case "sparam":
      return sparamLayout(part).pins;
    case "mutual":
      return [];
    case "verilog":
      return verilogLayout(part.verilog).pins;
    case "extsubckt":
      return extSubcktLayout(part, env).pins;
    case "block":
      return blockLayout(env.project.cells.find((c) => c.id === part.cell)).pins;
    case "noconn":
    default:
      return [{ name: "p", x: 0, y: 0 }];
  }
}

function localBox(part: Part, env: Env): Box {
  switch (part.kind) {
    case "device": {
      const dev = env.pdk.devices.find((d) => d.id === part.device);
      const sym = deviceSymbol(env.pdk, dev);
      if (sym) return { ...sym.box };
      if (dev && isTwoPin(dev.kind)) return { x1: -12, y1: -30, x2: hasRole(dev, "substrate") ? 20 : 12, y2: 30 };
      return { x1: -30, y1: -30, x2: 20, y2: 30 };
    }
    case "vsource":
    case "isource":
    case "bsource":
    case "port":
      return { x1: -16, y1: -30, x2: 16, y2: 30 };
    case "iprobe":
      return { x1: -30, y1: -12, x2: 30, y2: 12 };
    case "vcvs":
    case "vccs":
    case "ccvs":
    case "cccs":
    case "tline":
    case "balun":
      return { x1: -30, y1: -20, x2: 30, y2: 20 };
    case "vswitch":
      return { x1: -30, y1: -30, x2: 30, y2: 30 };
    case "sparam": {
      const { halfH } = sparamLayout(part);
      return { x1: -SPARAM_PIN_X, y1: -halfH, x2: SPARAM_PIN_X, y2: halfH };
    }
    case "mutual":
      return { x1: -24, y1: -16, x2: 24, y2: 16 };
    case "opamp":
      return { x1: -30, y1: -22, x2: 30, y2: 22 };
    case "verilog": {
      const { h } = verilogLayout(part.verilog);
      return { x1: -BLOCK_PIN_X, y1: -h / 2, x2: BLOCK_PIN_X, y2: h / 2 };
    }
    case "extsubckt": {
      const { h } = extSubcktLayout(part, env);
      return { x1: -BLOCK_PIN_X, y1: -h / 2, x2: BLOCK_PIN_X, y2: h / 2 };
    }
    case "res":
    case "cap":
    case "ind":
      return { x1: -12, y1: -30, x2: 12, y2: 30 };
    case "gnd":
      return { x1: -12, y1: 0, x2: 12, y2: 20 };
    case "vdd":
      return { x1: -12, y1: -20, x2: 12, y2: 0 };
    case "pin":
      if (part.dir === "power") return { x1: -10, y1: -20, x2: 10, y2: 0 };
      if (part.dir === "ground") return { x1: -10, y1: 0, x2: 10, y2: 20 };
      if (part.dir === "inout") return { x1: -16, y1: -8, x2: 16, y2: 8 };
      return part.dir === "out" ? { x1: 0, y1: -7, x2: 30, y2: 7 } : { x1: -30, y1: -7, x2: 0, y2: 7 };
    case "label":
      return { x1: -6, y1: -16, x2: 6, y2: 4 };
    case "noconn":
      return { x1: -7, y1: -7, x2: 7, y2: 7 };
    case "block": {
      const { pins, halfW, halfH } = blockLayout(env.project.cells.find((c) => c.id === part.cell));
      const xs = [-halfW, halfW, ...pins.map((p) => p.x)];
      const ys = [-halfH, halfH, ...pins.map((p) => p.y)];
      return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
    }
  }
}

/** Symbol coordinates -> sheet coordinates. Flip mirrors left/right before rotating. */
export function toWorld(part: Part, lx: number, ly: number): { x: number; y: number } {
  let x = part.flip ? -lx : lx;
  let y = ly;
  for (let i = 0; i < part.rot; i++) [x, y] = [-y, x];
  return { x: part.x + x, y: part.y + y };
}

/** Sheet offset relative to (part.x, part.y) -> symbol coordinates (exact inverse of `toWorld` offset). */
export function fromWorldOffset(part: Pick<Part, "rot" | "flip">, dx: number, dy: number): [number, number] {
  let x = dx;
  let y = dy;
  for (let i = 0; i < (4 - (part.rot % 4)) % 4; i++) [x, y] = [-y, x];
  if (part.flip) x = -x;
  return [x, y];
}

export function partPins(part: Part, env: Env): Pin[] {
  return localPins(part, env).map((p) => ({ name: p.name, ...toWorld(part, p.x, p.y) }));
}

export function partBox(part: Part, env: Env): Box {
  const b = localBox(part, env);
  const a = toWorld(part, b.x1, b.y1);
  const c = toWorld(part, b.x2, b.y2);
  return { x1: Math.min(a.x, c.x), y1: Math.min(a.y, c.y), x2: Math.max(a.x, c.x), y2: Math.max(a.y, c.y) };
}

export function fmtVolt(v: number | { supply: string }, pdk: Pdk): string {
  if (typeof v === "number") return `${Number(v.toPrecision(4))} V`;
  const s = pdk.supplies[v.supply === "default" ? pdk.defaultSupply : v.supply];
  return s ? `${s.nominal} V` : "VDD";
}

/** Short text for a source's value, shown beside its symbol and in the browser. */
/** A source's stimulus as its label shows it: a DC expression as written ("vcm"), like a passive's value expression. */
export function sourceSummary(part: Pick<Part, "wave" | "dcExpr" | "kind">, pdk: Pdk): string {
  if (part.dcExpr?.trim() && part.wave?.type === "dc") return part.dcExpr.trim();
  return waveSummary(part.wave, pdk, part.kind === "isource" ? "A" : "V");
}

export function waveSummary(w: Wave | undefined, pdk: Pdk, unit: "V" | "A" = "V"): string {
  const level = (v: number | { supply: string }) => (unit === "V" ? fmtVolt(v, pdk) : eng(typeof v === "number" ? v : 0, "A"));
  if (!w) return "";
  switch (w.type) {
    case "dc":
      return level(w.v);
    case "pulse":
      return `pulse ${level(w.v2)}`;
    case "sine":
      return `sin ${eng(w.amplitude, unit)} ${eng(w.freq, "Hz")}`;
    case "pwl":
      return `pwl ${w.points.length} pts`;
  }
}

/** "50 Ω", or with RF power "50 Ω · −20 dBm @ 2.4 GHz" (and the second tone). */
export function portSummary(part: Pick<Part, "z0" | "powerDbm" | "freq" | "power2Dbm" | "freq2">): string {
  const z = `${part.z0 ?? 50} Ω`;
  if (part.powerDbm === undefined) return z;
  const tone = (p: number, f: number | undefined) => `${Number(p.toFixed(2))} dBm${f ? ` @ ${eng(f, "Hz")}` : ""}`;
  const two = part.power2Dbm !== undefined ? ` + ${tone(part.power2Dbm, part.freq2)}` : "";
  return `${z} · ${tone(part.powerDbm, part.freq)}${two}`;
}

const PASSIVE_UNIT = { res: "Ω", cap: "F", ind: "H" } as const;
export const passiveSummary = (kind: "res" | "cap" | "ind", value: number): string => eng(value, PASSIVE_UNIT[kind]);

export function supplyNetName(key: string | undefined, pdk: Pdk): string {
  const k = !key || key === "default" ? pdk.defaultSupply : key;
  return k === pdk.defaultSupply ? "vdd" : `vdd_${k}`;
}

/** Where a part's name and the line under it (size or value) are written, in symbol coordinates. */
export interface LabelSpots {
  name: [number, number];
  sub: [number, number];
}

const shownParams = new WeakMap<Project, WeakMap<Part, Record<string, number> | undefined>>();

/**
 * A device's parameters as the netlist uses them: each `paramExprs` entry evaluated over the
 * project's and its cell's design variables (a stale literal in `params` is not what simulates).
 * An expression that does not evaluate keeps the literal.
 */
export function resolvedPartParams(part: Part, env: Env): Record<string, number> | undefined {
  const exprs = part.paramExprs;
  if (!exprs || !Object.keys(exprs).length) return part.params;
  let byPart = shownParams.get(env.project);
  if (!byPart) shownParams.set(env.project, (byPart = new WeakMap()));
  if (byPart.has(part)) return byPart.get(part);
  const cell = env.project.cells.find((c) => c.parts.includes(part)) ?? env.project.cells.find((c) => c.parts.some((x) => x.id === part.id));
  const vars = resolveDesignVars({ ...(env.project.params ?? {}), ...(cell?.params ?? {}) }, evalExpr).values;
  const out: Record<string, number> = { ...(part.params ?? {}) };
  for (const [k, e] of Object.entries(exprs)) {
    if (!e.trim()) continue;
    try {
      const v = evalParamExpr(e.trim(), vars, evalExpr);
      if (Number.isFinite(v)) out[k] = Number(v.toPrecision(6));
    } catch {
      // Left as drawn; the checks report the expression.
    }
  }
  byPart.set(part, out);
  return out;
}

/**
 * Name and size or value of the parts that carry them beside the symbol, with the place
 * they are written when nothing is in the way. Always reads upright: name above and value
 * below on horizontal symbols, and name over value on the clear side of vertical symbols.
 */
export function sideLabels(part: Part, env: Env): { at: LabelSpots; name: string; sub: string } | null {
  let tx: number;
  let name: string;
  let sub: string;
  switch (part.kind) {
    case "device": {
      const dev = env.pdk.devices.find((d) => d.id === part.device);
      const sym = deviceSymbol(env.pdk, dev);
      name = part.name;
      sub = dev ? deviceSummary(dev, resolvedPartParams(part, env)) : "";
      // A package symbol's own text slots, where it has them.
      if (sym?.text.name) return { at: { name: sym.text.name, sub: sym.text.value ?? [sym.text.name[0], sym.text.name[1] + 12.5] }, name, sub };
      // Clear of the symbol and selection frame: further out when it has a pin on that side.
      tx = sym ? Math.max(Math.abs(sym.box.x1), Math.abs(sym.box.x2)) + 6 : dev && isTwoPin(dev.kind) && !hasRole(dev, "substrate") ? 18 : 26;
      break;
    }
    case "vsource":
    case "isource":
      tx = 22;
      name = part.name;
      sub = sourceSummary(part, env.pdk);
      break;
    case "res":
    case "cap":
    case "ind":
      tx = 18;
      name = part.name;
      sub = part.valueExpr?.trim() ? part.valueExpr.trim() : passiveSummary(part.kind, part.value ?? PASSIVE_DEFAULT[part.kind]);
      break;
    case "bsource":
      tx = 22;
      name = part.name;
      sub = `${part.behavKind === "current" ? "I" : "V"}=${(part.expr ?? "0").slice(0, 18)}`;
      break;
    case "port":
      tx = 22;
      name = part.name;
      sub = portSummary(part);
      break;
    default:
      return null;
  }
  if (part.rot % 2 === 1) {
    // Horizontal symbol: name centered cleanly above, value/size centered cleanly below.
    const b = partBox(part, env);
    const yTop = b.y1 - part.y - 8;
    const yBot = b.y2 - part.y + 8;
    return { at: { name: fromWorldOffset(part, 0, yTop), sub: fromWorldOffset(part, 0, yBot) }, name, sub };
  }
  // Vertical symbol (0° or 180°): name over value on the clear side, tight vertical pitch.
  const side = (part.flip ? -1 : 1) * (part.rot === 2 ? -1 : 1);
  return { at: { name: fromWorldOffset(part, side * tx, -6), sub: fromWorldOffset(part, side * tx, 6.5) }, name, sub };
}

// Symbol geometry (pins, bounding box) and drawing for every kind of part.

import { deviceSummary, type DeviceKind, type Pdk, type PdkDevice, type PinRole } from "../../../core/pdk.ts";
import { parseVerilog } from "../../../core/verilog.ts";
import { eng } from "../ui/format.ts";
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

/** Pins of a cell when used as a block: inputs, outputs, inouts, power, then ground. */
export function cellPorts(cell: Cell): Port[] {
  const seen = new Set<string>();
  const pins = cell.parts
    .filter((p) => p.kind === "pin" && p.name)
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .filter((p) => (seen.has(p.name) ? false : (seen.add(p.name), true)));
  const ports: Port[] = pins.map((p) => ({ name: p.name, dir: p.dir ?? "in" }));
  const order: PinDir[] = ["in", "out", "inout", "power", "ground"];
  return order.flatMap((d) => ports.filter((p) => p.dir === d));
}

const BLOCK_HALF_W = 40;
const BLOCK_PIN_X = 60;

/** Builds a ready-made CustomSymbol from a preset shape and the cell's current ports. */
export function buildSymbolPreset(preset: SymbolPreset, ports: Port[]): CustomSymbol {
  const ins = ports.filter((p) => p.dir === "in");
  const outs = ports.filter((p) => p.dir === "out" || p.dir === "inout");
  const pwrs = ports.filter((p) => p.dir === "power");
  const gnds = ports.filter((p) => p.dir === "ground");
  const ys = (n: number) => Array.from({ length: n }, (_, i) => Math.round(((i - (n - 1) / 2) * 20) / 10) * 10);
  const xs = (n: number) => Array.from({ length: n }, (_, i) => Math.round(((i - (n - 1) / 2) * 20) / 10) * 10);

  if (preset === "opamp" || preset === "buffer" || preset === "inverter") {
    const halfW = 30;
    const halfH = Math.max(30, Math.ceil((Math.max(ins.length, 2) * 20) / 20) * 10);
    const shapes: SymbolShape[] = [
      { type: "polygon", points: [[-halfW, -halfH], [halfW, 0], [-halfW, halfH]] },
    ];
    if (preset === "opamp") {
      shapes.push({ type: "text", x: -halfW + 9, y: -10, text: "+" }, { type: "text", x: -halfW + 9, y: 10, text: "−" });
    }
    if (preset === "inverter") {
      shapes.push({ type: "circle", cx: halfW + 5, cy: 0, r: 5 });
    }
    const pinOutX = preset === "inverter" ? halfW + 20 : halfW + 20;
    const pins: { name: string; x: number; y: number }[] = [
      ...ins.map((p, i) => ({ name: p.name, x: -halfW - 20, y: ys(ins.length)[i] })),
      ...outs.map((p, i) => ({ name: p.name, x: pinOutX, y: ys(outs.length)[i] })),
      ...pwrs.map((p, i) => ({ name: p.name, x: xs(pwrs.length)[i], y: -halfH - 10 })),
      ...gnds.map((p, i) => ({ name: p.name, x: xs(gnds.length)[i], y: halfH + 10 })),
    ];
    return { preset, halfW, halfH, pins, shapes };
  }

  if (preset === "mux") {
    const rows = Math.max(ins.length, outs.length, 2);
    const halfW = 30;
    const halfH = rows * 10 + 10;
    const shapes: SymbolShape[] = [
      { type: "polygon", points: [[-halfW, -halfH], [halfW, -halfH + 12], [halfW, halfH - 12], [-halfW, halfH]] },
    ];
    const pins = [
      ...ins.map((p, i) => ({ name: p.name, x: -halfW - 20, y: ys(ins.length)[i] })),
      ...outs.map((p, i) => ({ name: p.name, x: halfW + 20, y: ys(outs.length)[i] })),
      ...pwrs.map((p, i) => ({ name: p.name, x: xs(pwrs.length)[i], y: -halfH - 20 })),
      ...gnds.map((p, i) => ({ name: p.name, x: xs(gnds.length)[i], y: halfH + 20 })),
    ];
    return { preset, halfW, halfH, pins, shapes };
  }

  if (preset === "circle") {
    const r = 30;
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
  const rows = Math.max(ins.length, outs.length, 1);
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

export function blockLayout(cell: Cell | undefined) {
  const ports = cell ? cellPorts(cell) : [];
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

function extSubcktLayout(part: Part, env: Env) {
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
  capacitor: { plus: [0, -30], minus: [0, 30], substrate: [20, 0] },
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

const hasRole = (dev: PdkDevice | undefined, role: PinRole) => !!dev?.pins.some((p) => p.role === role);
const isTwoPin = (kind: DeviceKind) => kind === "resistor" || kind === "capacitor" || kind === "diode";

/** Reference-name letter for each kind of device: M1, R1, C1, D1, Q1. */
export const DEVICE_LETTER: Record<DeviceKind, string> = { nmos: "M", pmos: "M", resistor: "R", capacitor: "C", diode: "D", npn: "Q", pnp: "Q" };

function verilogLayout(code: string | undefined) {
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

/** Pins in the symbol's own coordinates. */
export function localPins(part: Part, env: Env): Pin[] {
  switch (part.kind) {
    case "device": {
      const dev = env.pdk.devices.find((d) => d.id === part.device);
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

const PASSIVE_UNIT = { res: "Ω", cap: "F", ind: "H" } as const;
export const passiveSummary = (kind: "res" | "cap" | "ind", value: number): string => eng(value, PASSIVE_UNIT[kind]);

export function supplyNetName(key: string | undefined, pdk: Pdk): string {
  const k = !key || key === "default" ? pdk.defaultSupply : key;
  return k === pdk.defaultSupply ? "vdd" : `vdd_${k}`;
}

export interface Colors {
  ink: string;
  dim: string;
  accent: string;
  pin: string;
  bg: string;
  good: string;
  /** Colour of wires; part leads use it too, so a connection reads as one line. */
  wire?: string;
}

type C2D = CanvasRenderingContext2D;

const line = (c: C2D, ...pts: number[]) => {
  c.beginPath();
  c.moveTo(pts[0], pts[1]);
  for (let i = 2; i < pts.length; i += 2) c.lineTo(pts[i], pts[i + 1]);
  c.stroke();
};

/** Sheet colour, painted behind text so wires never strike through it. */
let halo = "";

function text(c: C2D, part: Part, lx: number, ly: number, s: string, color: string, size = 10, weight = "500", mode: "auto" | "center" | "inward" = "auto") {
  const p = toWorld(part, lx, ly);
  c.fillStyle = color;
  c.font = `${weight} ${size}px Inter, system-ui, sans-serif`;
  const dx = p.x - part.x;
  const outward = dx > 0 ? "left" : "right";
  c.textAlign = mode === "center" || Math.abs(dx) < 4 ? "center" : mode === "inward" ? (dx > 0 ? "right" : "left") : outward;
  c.textBaseline = "middle";
  if (halo) {
    c.strokeStyle = halo;
    c.lineWidth = 3.5;
    c.lineJoin = "round";
    c.strokeText(s, p.x, p.y);
  }
  c.fillText(s, p.x, p.y);
}

/** Where a part's name and the line under it (size or value) are written, in symbol coordinates. */
export interface LabelSpots {
  name: [number, number];
  sub: [number, number];
}

/**
 * Name and size or value of the parts that carry them beside the symbol, with the place
 * they are written when nothing is in the way. Null for every other kind of part.
 */
export function sideLabels(part: Part, env: Env): { at: LabelSpots; name: string; sub: string } | null {
  switch (part.kind) {
    case "device": {
      const dev = env.pdk.devices.find((d) => d.id === part.device);
      // Clear of the symbol: further out when it has a pin on that side.
      const tx = dev && isTwoPin(dev.kind) && !hasRole(dev, "substrate") ? 17 : 26;
      return { at: { name: [tx, -9], sub: [tx, 9] }, name: part.name, sub: dev ? deviceSummary(dev, part.params) : "" };
    }
    case "vsource":
    case "isource":
      return { at: { name: [20, -7], sub: [20, 8] }, name: part.name, sub: waveSummary(part.wave, env.pdk, part.kind === "isource" ? "A" : "V") };
    case "res":
    case "cap":
    case "ind":
      return { at: { name: [17, -8], sub: [17, 8] }, name: part.name, sub: part.valueExpr?.trim() ? part.valueExpr.trim() : passiveSummary(part.kind, part.value ?? PASSIVE_DEFAULT[part.kind]) };
    case "bsource":
      return { at: { name: [20, -7], sub: [20, 8] }, name: part.name, sub: `${part.behavKind === "current" ? "I" : "V"}=${(part.expr ?? "0").slice(0, 18)}` };
    case "port":
      return { at: { name: [20, -7], sub: [20, 8] }, name: part.name, sub: `${part.z0 ?? 50} Ω` };
    default:
      return null;
  }
}

/**
 * `labels` moves the name and size of a part away from where they are written by default;
 * the canvas passes it when a neighbour or a wire is in the way.
 * `nameAbove` draws a pin as its name alone, above the wire, like a wire name; the canvas
 * asks for that when a wire runs through the place where the flag and name would be.
 */
export function drawPart(c: C2D, part: Part, env: Env, col: Colors, ink = col.ink, nameAbove = false, labels?: LabelSpots) {
  c.save();
  c.translate(part.x, part.y);
  c.rotate((part.rot * Math.PI) / 2);
  if (part.flip) c.scale(-1, 1);
  c.strokeStyle = ink;
  c.fillStyle = ink;
  c.lineWidth = 1.6;
  c.lineCap = "round";
  c.lineJoin = "round";

  // Leads take the wire colour (unless the part is highlighted); bodies are filled with
  // the sheet colour so a wire passing behind a symbol does not show through it.
  const lead = ink === col.ink ? col.wire ?? ink : ink;
  const leads = (...pts: number[]) => {
    c.strokeStyle = lead;
    c.lineWidth = 1.6;
    line(c, ...pts);
    c.strokeStyle = ink;
  };
  halo = col.bg;

  const body = () => {
    c.fillStyle = col.bg;
    c.fill();
    c.stroke();
    c.fillStyle = ink;
  };
  // Two-terminal bodies, shared by PDK devices and ideal parts. All sit between y = -16 and 16.
  const resistor = () => {
    leads(0, -30, 0, -16);
    leads(0, 16, 0, 30);
    line(c, 0, -16, 6, -13.3, -6, -8, 6, -2.7, -6, 2.7, 6, 8, -6, 13.3, 0, 16);
  };
  const capacitor = () => {
    leads(0, -30, 0, -3);
    leads(0, 3, 0, 30);
    c.lineWidth = 2;
    line(c, -10, -3, 10, -3);
    line(c, -10, 3, 10, 3);
    c.lineWidth = 1.6;
  };
  // The well or substrate under a resistor or capacitor: a bar beside it with its own lead.
  const under = () => {
    leads(20, 0, 13, 0);
    c.lineWidth = 1.3;
    line(c, 13, -9, 13, 9);
    c.lineWidth = 1.6;
  };
  const arrowHead = (x: number, y: number, dx: number, dy: number, size = 6) => {
    // Tip at (x, y), pointing along (dx, dy).
    const n = Math.hypot(dx, dy) || 1;
    const ux = dx / n;
    const uy = dy / n;
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(x - ux * size - uy * size * 0.5, y - uy * size + ux * size * 0.5);
    c.lineTo(x - ux * size + uy * size * 0.5, y - uy * size - ux * size * 0.5);
    c.closePath();
    c.fill();
  };
  const dev = part.kind === "device" ? env.pdk.devices.find((d) => d.id === part.device) : undefined;
  const kind = dev?.kind ?? "nmos";

  switch (part.kind) {
    case "device": {
      if (kind === "resistor" || kind === "capacitor") {
        if (kind === "resistor") resistor();
        else capacitor();
        if (hasRole(dev, "substrate")) under();
        break;
      }
      if (kind === "diode") {
        // Anode on top, so the arrow points down to the cathode bar.
        leads(0, -30, 0, -6);
        leads(0, 6, 0, 30);
        c.beginPath();
        c.moveTo(-7, -6);
        c.lineTo(7, -6);
        c.lineTo(0, 6);
        c.closePath();
        body();
        line(c, -7, 6, 7, 6);
        // A third terminal (ESD diodes: the other rail, through the well diode).
        if (hasRole(dev, "substrate")) under();
        break;
      }
      if (kind === "npn" || kind === "pnp") {
        const npn = kind === "npn";
        leads(-30, 0, -8, 0);
        leads(0, -16, 0, -30);
        leads(0, 16, 0, 30);
        c.lineWidth = 2.2;
        line(c, -8, -11, -8, 11);
        c.lineWidth = 1.6;
        line(c, -8, -5, 0, -16);
        line(c, -8, 5, 0, 16);
        // The arrow is on the emitter: leaving the base for an NPN (emitter at the bottom),
        // entering it for a PNP (emitter on top).
        if (npn) arrowHead(0, 16, 8, 11);
        else arrowHead(-5.5, -8.4, -8, 11);
        if (hasRole(dev, "substrate")) {
          leads(20, 0, 11, 0);
          c.lineWidth = 1.3;
          line(c, 11, -5, 11, 5);
          c.lineWidth = 1.6;
        }
        break;
      }
      const p = kind === "pmos";
      leads(-30, 0, p ? -19 : -13, 0);
      leads(0, -18, 0, -30);
      leads(0, 18, 0, 30);
      leads(12, 0, 20, 0);
      if (p) {
        c.beginPath();
        c.arc(-16, 0, 3, 0, Math.PI * 2);
        c.fillStyle = col.bg;
        c.fill();
        c.stroke();
        c.fillStyle = ink;
      }
      c.lineWidth = 2.2;
      line(c, -12, -11, -12, 11);
      line(c, -6, -14, -6, 14);
      c.lineWidth = 1.6;
      line(c, -6, -10, 0, -10, 0, -18);
      line(c, -6, 10, 0, 10, 0, 18);
      line(c, -6, 0, 12, 0);
      // Bulk arrow: towards the channel for NMOS, away from it for PMOS.
      c.beginPath();
      if (p) {
        c.moveTo(10, 0);
        c.lineTo(3, -4);
        c.lineTo(3, 4);
      } else {
        c.moveTo(-5, 0);
        c.lineTo(2, -4);
        c.lineTo(2, 4);
      }
      c.closePath();
      c.fill();
      break;
    }
    case "vsource": {
      leads(0, -30, 0, -14);
      leads(0, 14, 0, 30);
      c.beginPath();
      c.arc(0, 0, 14, 0, Math.PI * 2);
      c.fillStyle = col.bg;
      c.fill();
      c.stroke();
      c.lineWidth = 1.3;
      if (part.wave?.type === "pulse") {
        line(c, -8, 4, -4, 4, -4, -4, 2, -4, 2, 4, 8, 4);
      } else if (part.wave?.type === "sine") {
        c.beginPath();
        c.moveTo(-8, 0);
        c.bezierCurveTo(-5, -9, -3, -9, 0, 0);
        c.bezierCurveTo(3, 9, 5, 9, 8, 0);
        c.stroke();
      } else if (part.wave?.type === "pwl") {
        line(c, -8, 5, -4, -4, 0, 1, 4, -5, 8, 3);
      } else {
        line(c, -3, -6, 3, -6);
        line(c, 0, -9, 0, -3);
        line(c, -3, 7, 3, 7);
      }
      break;
    }
    case "isource": {
      // The arrow shows the way the current flows through the source: in at plus, out at minus.
      leads(0, -30, 0, -14);
      leads(0, 14, 0, 30);
      c.beginPath();
      c.arc(0, 0, 14, 0, Math.PI * 2);
      body();
      c.lineWidth = 1.3;
      line(c, 0, -8, 0, 4);
      arrowHead(0, 9, 0, 1, 6);
      break;
    }
    case "res":
      resistor();
      break;
    case "cap":
      capacitor();
      break;
    case "ind": {
      leads(0, -30, 0, -16);
      leads(0, 16, 0, 30);
      c.beginPath();
      for (let i = 0; i < 4; i++) c.arc(0, -12 + i * 8, 4, -Math.PI / 2, Math.PI / 2);
      c.stroke();
      break;
    }
    case "vcvs":
    case "vccs":
    case "ccvs":
    case "cccs": {
      leads(-30, -10, -16, -10);
      leads(-30, 10, -16, 10);
      leads(16, -10, 30, -10);
      leads(16, 10, 30, 10);
      // Control leads dashed to diamond, diamond body on output side.
      c.beginPath();
      c.moveTo(0, -17);
      c.lineTo(17, 0);
      c.lineTo(0, 17);
      c.lineTo(-17, 0);
      c.closePath();
      body();
      c.lineWidth = 1.3;
      if (part.kind === "vcvs" || part.kind === "ccvs") {
        // Voltage output: + and -
        line(c, -2.5, -6, 2.5, -6);
        line(c, 0, -8.5, 0, -3.5);
        line(c, -2.5, 6.5, 2.5, 6.5);
      } else {
        // Current output: arrow
        line(c, 0, -7, 0, 4);
        arrowHead(0, 8, 0, 1, 5);
      }
      // Control sense markers on left
      if (part.kind === "ccvs" || part.kind === "cccs") {
        line(c, -23, -10, -23, 10);
        arrowHead(-23, 3, 0, 1, 4.5);
      }
      break;
    }
    case "bsource": {
      leads(0, -30, 0, -14);
      leads(0, 14, 0, 30);
      c.beginPath();
      c.arc(0, 0, 14, 0, Math.PI * 2);
      body();
      c.font = "700 12px Inter, system-ui, sans-serif";
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText("B", 0, 0.5);
      break;
    }
    case "vswitch": {
      leads(-30, -10, -10, -10);
      leads(-30, 10, -10, 10);
      leads(20, -30, 20, -10);
      leads(20, 10, 20, 30);
      c.beginPath();
      c.roundRect(-12, -16, 40, 32, 4);
      body();
      // Switch contact arm
      c.beginPath();
      c.arc(20, -10, 2, 0, Math.PI * 2);
      c.arc(20, 10, 2, 0, Math.PI * 2);
      c.fill();
      line(c, 20, 10, 11, -8);
      c.setLineDash([2, 2]);
      line(c, -8, 0, 14, 0);
      c.setLineDash([]);
      break;
    }
    case "iprobe": {
      leads(-30, 0, -14, 0);
      leads(14, 0, 30, 0);
      c.beginPath();
      c.roundRect(-14, -9, 28, 18, 4);
      body();
      c.lineWidth = 1.4;
      line(c, -8, 0, 5, 0);
      arrowHead(9, 0, 1, 0, 5.5);
      break;
    }
    case "port": {
      leads(0, -30, 0, -14);
      leads(0, 14, 0, 30);
      c.beginPath();
      c.arc(0, 0, 14, 0, Math.PI * 2);
      body();
      c.font = "700 10px Inter, system-ui, sans-serif";
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(`P${part.portNum ?? 1}`, 0, 0.5);
      break;
    }
    case "opamp": {
      leads(-30, -10, -18, -10);
      leads(-30, 10, -18, 10);
      leads(20, 0, 30, 0);
      c.beginPath();
      c.moveTo(-18, -20);
      c.lineTo(20, 0);
      c.lineTo(-18, 20);
      c.closePath();
      body();
      c.lineWidth = 1.3;
      line(c, -14, -10, -8, -10);
      line(c, -11, -13, -11, -7);
      line(c, -14, 10, -8, 10);
      break;
    }
    case "tline": {
      leads(-30, -10, -16, -10);
      leads(-30, 10, -16, 10);
      leads(16, -10, 30, -10);
      leads(16, 10, 30, 10);
      c.beginPath();
      c.roundRect(-16, -14, 32, 28, 6);
      body();
      line(c, -16, -6, 16, -6);
      line(c, -16, 6, 16, 6);
      break;
    }
    case "balun": {
      leads(-30, -10, -12, -10);
      leads(-30, 10, -12, 10);
      leads(12, -10, 30, -10);
      leads(12, 10, 30, 10);
      c.beginPath();
      c.roundRect(-16, -16, 32, 32, 4);
      body();
      for (let i = 0; i < 3; i++) {
        c.beginPath();
        c.arc(-10, -6.5 + i * 6.5, 3.2, -Math.PI / 2, Math.PI / 2);
        c.stroke();
        c.beginPath();
        c.arc(10, -6.5 + i * 6.5, 3.2, Math.PI / 2, -Math.PI / 2);
        c.stroke();
      }
      line(c, -2, -11, -2, 11);
      line(c, 2, -11, 2, 11);
      break;
    }
    case "verilog": {
      const { pins, h } = verilogLayout(part.verilog);
      for (const p of pins) leads(p.x, p.y, p.x < 0 ? -BLOCK_HALF_W : BLOCK_HALF_W, p.y);
      c.beginPath();
      c.roundRect(-BLOCK_HALF_W, -h / 2, BLOCK_HALF_W * 2, h, 6);
      body();
      break;
    }
    case "gnd":
      leads(0, 0, 0, 10);
      line(c, -11, 10, 11, 10);
      line(c, -7, 14, 7, 14);
      line(c, -3, 18, 3, 18);
      break;
    case "vdd":
      leads(0, 0, 0, -12);
      c.lineWidth = 2.2;
      line(c, -10, -12, 10, -12);
      break;
    case "pin": {
      // A small solid flag whose point (input) or back (output) sits on the connection,
      // with the name written beside it, as in Virtuoso and xschem.
      if (nameAbove && part.dir !== "power" && part.dir !== "ground") break;
      c.beginPath();
      if (part.dir === "out") {
        c.moveTo(0, -4);
        c.lineTo(8, -4);
        c.lineTo(12, 0);
        c.lineTo(8, 4);
        c.lineTo(0, 4);
      } else if (part.dir === "inout") {
        c.moveTo(0, 0);
        c.lineTo(6, -5);
        c.lineTo(14, 0);
        c.lineTo(6, 5);
      } else if (part.dir === "power") {
        c.moveTo(0, 0);
        c.lineTo(0, -10);
        c.moveTo(-7, -10);
        c.lineTo(7, -10);
        c.lineWidth = 1.6;
        c.stroke();
        break;
      } else if (part.dir === "ground") {
        c.moveTo(0, 0);
        c.lineTo(0, 8);
        c.moveTo(-7, 8);
        c.lineTo(7, 8);
        c.moveTo(-4, 12);
        c.lineTo(4, 12);
        c.lineWidth = 1.4;
        c.stroke();
        break;
      } else {
        c.moveTo(-12, -4);
        c.lineTo(-4, -4);
        c.lineTo(0, 0);
        c.lineTo(-4, 4);
        c.lineTo(-12, 4);
      }
      c.closePath();
      c.lineWidth = 1;
      c.fill();
      c.stroke();
      break;
    }
    case "label":
      // A wire name is only text sitting on the wire, as in Virtuoso.
      break;
    case "noconn":
      c.beginPath();
      c.moveTo(-5, -5);
      c.lineTo(5, 5);
      c.moveTo(-5, 5);
      c.lineTo(5, -5);
      c.lineWidth = 1.5;
      c.stroke();
      break;
    case "extsubckt": {
      const { pins, h } = extSubcktLayout(part, env);
      for (const p of pins) leads(p.x, p.y, p.x < 0 ? -BLOCK_HALF_W : BLOCK_HALF_W, p.y);
      c.beginPath();
      c.roundRect(-BLOCK_HALF_W, -h / 2, BLOCK_HALF_W * 2, h, 4);
      c.fillStyle = col.bg;
      c.fill();
      c.setLineDash([4, 2]);
      c.stroke();
      c.setLineDash([]);
      break;
    }
    case "block": {
      const cell = env.project.cells.find((x) => x.id === part.cell);
      const { pins, halfW, halfH, shapes } = blockLayout(cell);
      // Draw leads from each pin toward the symbol body edge.
      for (const p of pins) {
        const bx = Math.max(-halfW, Math.min(halfW, p.x));
        const by = Math.max(-halfH, Math.min(halfH, p.y));
        leads(p.x, p.y, bx, by);
      }
      if (shapes && shapes.length) {
        for (const s of shapes) {
          c.beginPath();
          if (s.type === "rect") {
            c.roundRect(s.x, s.y, s.w, s.h, 4);
            c.fillStyle = col.bg;
            c.fill();
            c.stroke();
          } else if (s.type === "polygon" && s.points.length >= 2) {
            c.moveTo(s.points[0][0], s.points[0][1]);
            for (let i = 1; i < s.points.length; i++) c.lineTo(s.points[i][0], s.points[i][1]);
            c.closePath();
            c.fillStyle = col.bg;
            c.fill();
            c.stroke();
          } else if (s.type === "circle") {
            c.arc(s.cx, s.cy, s.r, 0, Math.PI * 2);
            c.fillStyle = col.bg;
            c.fill();
            c.stroke();
          } else if (s.type === "line") {
            c.moveTo(s.x1, s.y1);
            c.lineTo(s.x2, s.y2);
            c.stroke();
          } else if (s.type === "text") {
            c.fillStyle = ink;
            c.font = "600 10px Inter, system-ui, sans-serif";
            c.textAlign = "center";
            c.textBaseline = "middle";
            c.fillText(s.text, s.x, s.y);
          }
        }
      } else {
        c.beginPath();
        c.roundRect(-halfW, -halfH, halfW * 2, halfH * 2, 6);
        c.fillStyle = col.bg;
        c.fill();
        c.stroke();
      }
      break;
    }
  }
  c.restore();

  // Text is drawn upright, whatever the rotation.
  switch (part.kind) {
    case "device":
    case "vsource":
    case "isource":
    case "res":
    case "cap":
    case "ind":
    case "bsource":
    case "port": {
      const side = sideLabels(part, env)!;
      const at = labels ?? side.at;
      text(c, part, at.name[0], at.name[1], side.name, ink, 10, "500");
      if (side.sub) text(c, part, at.sub[0], at.sub[1], side.sub, col.dim, 9);
      break;
    }
    case "vcvs":
    case "vccs":
    case "ccvs":
    case "cccs": {
      const u = part.kind === "vccs" ? "S" : part.kind === "ccvs" ? "Ω" : "";
      text(c, part, 0, -24, part.name, ink, 10, "500", "center");
      text(c, part, 0, 24, `${part.kind.toUpperCase()} ${eng(part.gain ?? 1, u)}`, col.dim, 9, "500", "center");
      break;
    }
    case "vswitch":
      text(c, part, 0, -24, part.name, ink, 10, "500", "center");
      text(c, part, 0, 24, `Vt=${eng(part.vt ?? 0.9, "V")}`, col.dim, 9, "500", "center");
      break;
    case "iprobe":
      text(c, part, 0, -17, part.name, ink, 10, "500", "center");
      text(c, part, 0, 17, "loop probe", col.dim, 8.5, "500", "center");
      break;
    case "opamp":
      text(c, part, 0, -26, part.name, ink, 10, "500", "center");
      text(c, part, 0, 26, `GBW ${eng(part.gbw ?? 100e6, "Hz")}`, col.dim, 9, "500", "center");
      break;
    case "tline":
      text(c, part, 0, -22, part.name, ink, 10, "500", "center");
      text(c, part, 0, 22, `${part.z0 ?? 50} Ω · ${eng(part.td ?? 1e-9, "s")}`, col.dim, 9, "500", "center");
      break;
    case "balun":
      text(c, part, 0, -23, part.name, ink, 10, "500", "center");
      text(c, part, 0, 23, `1:${part.ratio ?? 1}`, col.dim, 9, "500", "center");
      break;
    case "verilog": {
      const { pins, h, modName } = verilogLayout(part.verilog);
      text(c, part, 0, -h / 2 - 9, `${part.name}  ${modName} (RTL)`, ink, 10, "500");
      for (const p of pins) text(c, part, p.x < 0 ? -BLOCK_HALF_W + 5 : BLOCK_HALF_W - 5, p.y, p.name, col.dim, 9, "500", "inward");
      break;
    }
    case "vdd":
      text(c, part, 0, -21, supplyNetName(part.supply, env.pdk).toUpperCase(), ink, 10, "500");
      break;
    case "pin":
      if (part.dir === "power") text(c, part, 0, -18, part.name || "VDD", ink, 9.5, "600", "center");
      else if (part.dir === "ground") text(c, part, 0, 20, part.name || "VSS", ink, 9.5, "600", "center");
      else if (part.dir === "inout") text(c, part, 18, 0, part.name || "?", ink, 10, "500");
      else if (nameAbove) text(c, part, part.dir === "out" ? 10 : -10, -8, part.name || "?", ink, 10, "500", "center");
      else text(c, part, part.dir === "out" ? 17 : -17, 0, part.name || "?", ink, 10, "500");
      break;
    case "label":
      text(c, part, 0, -8, part.name || "?", ink === col.ink ? col.wire ?? col.accent : ink, 10, "500", "center");
      break;
    case "noconn":
      break;
    case "extsubckt": {
      const { pins, h, name } = extSubcktLayout(part, env);
      text(c, part, 0, -h / 2 - 9, `${part.name}  ${name} (.subckt)`, ink, 10, "500");
      for (const p of pins) text(c, part, p.x < 0 ? -BLOCK_HALF_W + 5 : BLOCK_HALF_W - 5, p.y, p.name, col.dim, 9, "500", "inward");
      break;
    }
    case "block": {
      const cell = env.project.cells.find((x) => x.id === part.cell);
      const { pins, halfW, halfH, custom } = blockLayout(cell);
      const view = part.view && part.view !== "schematic" ? cell?.views?.find((v) => v.id === part.view) : undefined;
      const tag = view ? ` [${view.kind === "extracted" ? "PEX" : view.kind === "behavioral" ? "RTL" : view.name}]` : "";
      text(c, part, 0, -halfH - 9, `${part.name}  ${cell?.name ?? "missing block"}${tag}`, ink, 10, "500");
      if (!custom) {
        for (const p of pins) {
          if (Math.abs(p.y) > halfH) {
            text(c, part, p.x, p.y < 0 ? -halfH + 8 : halfH - 8, p.name, col.dim, 8.5, "500", "center");
          } else {
            text(c, part, p.x < 0 ? -halfW + 5 : halfW - 5, p.y, p.name, col.dim, 9, "500", "inward");
          }
        }
      }
      break;
    }
  }
}

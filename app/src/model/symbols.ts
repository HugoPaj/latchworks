// Symbol geometry (pins, bounding box) and drawing for every kind of part.

import { deviceSummary, type DeviceKind, type Pdk, type PdkDevice, type PinRole } from "../../../core/pdk.ts";
import { eng } from "../ui/format.ts";
import type { Cell, Part, Project, Wave } from "./types.ts";

/** Value of an ideal resistor (ohm), capacitor (farad) or inductor (henry) that has none set yet. */
export const PASSIVE_DEFAULT = { res: 1e3, cap: 1e-12, ind: 1e-9 } as const;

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
  dir: "in" | "out";
}

/** Pins of a cell when used as a block: inputs (left) then outputs (right), top to bottom. */
export function cellPorts(cell: Cell): Port[] {
  const seen = new Set<string>();
  const pins = cell.parts
    .filter((p) => p.kind === "pin" && p.name)
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .filter((p) => (seen.has(p.name) ? false : (seen.add(p.name), true)));
  const ports = pins.map((p) => ({ name: p.name, dir: p.dir ?? "in" }));
  return [...ports.filter((p) => p.dir === "in"), ...ports.filter((p) => p.dir === "out")];
}

const BLOCK_HALF_W = 40;
const BLOCK_PIN_X = 60;

function blockLayout(cell: Cell | undefined) {
  const ports = cell ? cellPorts(cell) : [];
  const ins = ports.filter((p) => p.dir === "in");
  const outs = ports.filter((p) => p.dir === "out");
  const rows = Math.max(ins.length, outs.length, 1);
  const h = rows * 20 + 20;
  // Keep every pin on the 10 px grid.
  const ys = (n: number) => Array.from({ length: n }, (_, i) => Math.round(((i - (n - 1) / 2) * 20) / 10) * 10);
  const pins: Pin[] = [
    ...ins.map((p, i) => ({ name: p.name, x: -BLOCK_PIN_X, y: ys(ins.length)[i] })),
    ...outs.map((p, i) => ({ name: p.name, x: BLOCK_PIN_X, y: ys(outs.length)[i] })),
  ];
  return { pins, h, ins, outs };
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
  diode: { anode: [0, -30], cathode: [0, 30] },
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
    case "res":
    case "cap":
    case "ind":
      return [{ name: "p", x: 0, y: -30 }, { name: "n", x: 0, y: 30 }];
    case "block":
      return blockLayout(env.project.cells.find((c) => c.id === part.cell)).pins;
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
      return { x1: -16, y1: -30, x2: 16, y2: 30 };
    case "res":
    case "cap":
    case "ind":
      return { x1: -12, y1: -30, x2: 12, y2: 30 };
    case "gnd":
      return { x1: -12, y1: 0, x2: 12, y2: 20 };
    case "vdd":
      return { x1: -12, y1: -20, x2: 12, y2: 0 };
    case "pin":
      return part.dir === "out" ? { x1: 0, y1: -7, x2: 30, y2: 7 } : { x1: -30, y1: -7, x2: 0, y2: 7 };
    case "label":
      return { x1: -6, y1: -16, x2: 6, y2: 4 };
    case "block": {
      const { h } = blockLayout(env.project.cells.find((c) => c.id === part.cell));
      return { x1: -BLOCK_PIN_X, y1: -h / 2, x2: BLOCK_PIN_X, y2: h / 2 };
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

/**
 * `nameAbove` draws a pin as its name alone, above the wire, like a wire name; the canvas
 * asks for that when a wire runs through the place where the flag and name would be.
 */
export function drawPart(c: C2D, part: Part, env: Env, col: Colors, ink = col.ink, nameAbove = false) {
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
      if (nameAbove) break;
      c.beginPath();
      if (part.dir === "out") {
        c.moveTo(0, -4);
        c.lineTo(8, -4);
        c.lineTo(12, 0);
        c.lineTo(8, 4);
        c.lineTo(0, 4);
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
    case "block": {
      const cell = env.project.cells.find((x) => x.id === part.cell);
      const { pins, h } = blockLayout(cell);
      for (const p of pins) leads(p.x, p.y, p.x < 0 ? -BLOCK_HALF_W : BLOCK_HALF_W, p.y);
      c.beginPath();
      c.roundRect(-BLOCK_HALF_W, -h / 2, BLOCK_HALF_W * 2, h, 6);
      c.fillStyle = col.bg;
      c.fill();
      c.stroke();
      break;
    }
  }
  c.restore();

  // Text is drawn upright, whatever the rotation.
  switch (part.kind) {
    case "device": {
      const summary = dev ? deviceSummary(dev, part.params) : "";
      // Name and key values sit clear of the symbol: further out when it has a pin on that side.
      const tx = dev && isTwoPin(dev.kind) && !hasRole(dev, "substrate") ? 17 : 26;
      text(c, part, tx, -9, part.name, ink, 10, "500");
      if (summary) text(c, part, tx, 9, summary, col.dim, 9);
      break;
    }
    case "vsource":
    case "isource": {
      text(c, part, 20, -7, part.name, ink, 10, "500");
      const s = waveSummary(part.wave, env.pdk, part.kind === "isource" ? "A" : "V");
      if (s) text(c, part, 20, 8, s, col.dim, 9);
      break;
    }
    case "res":
    case "cap":
    case "ind":
      text(c, part, 17, -8, part.name, ink, 10, "500");
      text(c, part, 17, 8, passiveSummary(part.kind, part.value ?? PASSIVE_DEFAULT[part.kind]), col.dim, 9);
      break;
    case "vdd":
      text(c, part, 0, -21, supplyNetName(part.supply, env.pdk).toUpperCase(), ink, 10, "500");
      break;
    case "pin":
      if (nameAbove) text(c, part, part.dir === "out" ? 10 : -10, -8, part.name || "?", ink, 10, "500", "center");
      else text(c, part, part.dir === "out" ? 17 : -17, 0, part.name || "?", ink, 10, "500");
      break;
    case "label":
      text(c, part, 0, -8, part.name || "?", ink === col.ink ? col.wire ?? col.accent : ink, 10, "500", "center");
      break;
    case "block": {
      const cell = env.project.cells.find((x) => x.id === part.cell);
      const { pins, h } = blockLayout(cell);
      text(c, part, 0, -h / 2 - 9, `${part.name}  ${cell?.name ?? "missing block"}`, ink, 10, "500");
      for (const p of pins) text(c, part, p.x < 0 ? -BLOCK_HALF_W + 5 : BLOCK_HALF_W - 5, p.y, p.name, col.dim, 9, "500", "inward");
      break;
    }
  }
}

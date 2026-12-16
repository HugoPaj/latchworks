// Headless SVG renderers for agents: schematics, waveform / Bode plots and layouts as plain
// SVG text. No browser, canvas or DOM: everything is computed from the model and written
// as a string, so a multimodal agent can look at any view of a design.

import { LAYERS, flattenLayout, type Box as LBox, type DrcViolation, type LayerName, type LayoutCell, type RatsnestLine } from "./layout.ts";
import type { AnalogLintReport } from "./analog-lint.ts";
import type { OpValues } from "./oppoint.ts";
import { connectivity } from "./model/connectivity.ts";
import { localPins, partBox, partPins, sideLabels, supplyNetName, toWorld, type Env } from "./model/symbols.ts";
import { deviceSymbol } from "./model/pdk-symbol.ts";
import { labelInputs, placeLabels } from "./model/label-place.ts";
import type { Cell, Part, SymbolShape } from "./model/types.ts";

const esc = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const r1 = (n: number) => Math.round(n * 10) / 10;

function safePartBox(part: Part, env: Env, fallback: { x1: number; y1: number; x2: number; y2: number }) {
  try {
    return partBox(part, env);
  } catch {
    // Unknown or incomplete symbols (e.g. missing child block) fall back to a nominal outline.
    return fallback;
  }
}

function eng(v: number, unit = ""): string {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a === 0) return `0${unit}`;
  const steps: [number, string][] = [[1e12, "T"], [1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"], [1e-18, "a"]];
  for (const [s, p] of steps) if (a >= s * 0.9995) return `${Number((v / s).toPrecision(3))}${p}${unit}`;
  return `${v.toExponential(2)}${unit}`;
}

export type Theme = "dark" | "light" | "print";

const THEMES = {
  dark: { bg: "#14161a", grid: "#23262d", ink: "#d6dae1", dim: "#8b93a1", wire: "#5fb3ff", label: "#ffcf5c", accent: "#ff7ab6", warn: "#ffb020", err: "#ff4d4f", ok: "#3ddc84", axis: "#9aa3b2" },
  light: { bg: "#ffffff", grid: "#eef0f3", ink: "#1f2328", dim: "#6b7280", wire: "#1d6fd6", label: "#b45309", accent: "#c2185b", warn: "#d97706", err: "#dc2626", ok: "#15803d", axis: "#4b5563" },
  // Paper: black ink, wires in dark blue, no dot grid (see `renderSchematicSvg`'s `grid`).
  print: { bg: "#ffffff", grid: "#e5e7eb", ink: "#000000", dim: "#404040", wire: "#0b3d91", label: "#7c2d12", accent: "#9d174d", warn: "#b45309", err: "#b91c1c", ok: "#166534", axis: "#262626" },
};

// ---------- schematic ----------

export interface SchematicSvgOptions {
  /** Operating point by device path ("M1") or a list, for region / Id badges. */
  op?: Map<string, OpValues> | OpValues[] | null;
  /** SOA and other lint findings: devices with errors or warnings get a ring. */
  lint?: AnalogLintReport | null;
  highlightDevices?: string[];
  highlightNets?: string[];
  width?: number;
  height?: number;
  theme?: Theme;
  /** Show automatic net names on wires (default false). */
  netNames?: boolean;
  /** The dot grid behind the drawing (default: on, except for the print theme). */
  grid?: boolean;
  /** The cell and PDK name in the top-left corner (default true). */
  caption?: boolean;
  /** Size the SVG in millimetres for a page this wide (A4 landscape: 277) instead of pixels. */
  pageWidthMm?: number;
}

const REGION_COLOR: Record<string, string> = { saturation: "#3ddc84", triode: "#ffb020", subthreshold: "#5fb3ff", cutoff: "#9aa3b2" };

/** A package symbol's or custom block symbol's shapes as SVG, in its own coordinates. */
function shapesSvg(shapes: SymbolShape[], ink: string): string {
  return shapes
    .map((s) => {
      switch (s.type) {
        case "line":
          return `<line x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}"/>`;
        case "rect":
          return `<rect x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" rx="4"/>`;
        case "circle":
          return `<circle cx="${s.cx}" cy="${s.cy}" r="${s.r}"/>`;
        case "polygon":
          return `<polygon points="${s.points.map(([x, y]) => `${x},${y}`).join(" ")}"/>`;
        case "text":
          return `<text x="${s.x}" y="${s.y}" font-size="10" text-anchor="middle" dominant-baseline="middle" stroke="none" fill="${ink}">${esc(s.text)}</text>`;
      }
    })
    .join("");
}

/** The body of a part in its own coordinates (origin at the part's position). */
function symbolBody(part: Part, env: Env, ink: string): string {
  const L = (x1: number, y1: number, x2: number, y2: number) => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
  switch (part.kind) {
    case "device": {
      const dev = env.pdk.devices.find((d) => d.id === part.device);
      // The package's own symbol, as the canvas draws it.
      const sym = deviceSymbol(env.pdk, dev);
      if (sym) return shapesSvg(sym.shapes, ink);
      const kind = dev?.kind ?? "nmos";
      if (kind === "nmos" || kind === "pmos") {
        const p = kind === "pmos";
        const top = p ? "s" : "d";
        void top;
        return [
          L(-30, 0, p ? -18 : -14, 0),
          p ? `<circle cx="-15" cy="0" r="3" fill="none"/>` : "",
          L(-12, -14, -12, 14),
          L(-6, -18, -6, 18),
          L(-6, -12, 0, -12),
          L(0, -12, 0, -30),
          L(-6, 12, 0, 12),
          L(0, 12, 0, 30),
          L(-6, 0, 20, 0),
          // Arrow on the source side.
          p ? `<path d="M-2,-12 l-4,-3 v6 z" fill="${ink}"/>` : `<path d="M-6,12 l4,-3 v6 z" fill="${ink}"/>`,
        ].join("");
      }
      if (kind === "resistor") return `${L(0, -30, 0, -18)}<path d="M0,-18 l6,3 l-12,6 l12,6 l-12,6 l12,6 l-6,3" fill="none"/>${L(0, 18, 0, 30)}`;
      if (kind === "capacitor") return `${L(0, -30, 0, -4)}${L(-10, -4, 10, -4)}${L(-10, 4, 10, 4)}${L(0, 4, 0, 30)}`;
      if (kind === "inductor") return `${L(0, -30, 0, -16)}<path d="M0,-16 a5,4 0 0 1 0,8 a5,4 0 0 1 0,8 a5,4 0 0 1 0,8 a5,4 0 0 1 0,8" fill="none"/>${L(0, 16, 0, 30)}${L(6, 0, 20, 0)}${dev?.pins.some((q) => q.role === "centretap") ? L(-20, 0, 0, 0) : ""}`;
      if (kind === "diode") return `${L(0, -30, 0, -8)}<path d="M-8,-8 h16 l-8,12 z" fill="none"/>${L(-8, 6, 8, 6)}${L(0, 6, 0, 30)}`;
      // Bipolar.
      return `${L(-30, 0, -10, 0)}${L(-10, -14, -10, 14)}${L(-10, -6, 0, -18)}${L(0, -18, 0, -30)}${L(-10, 6, 0, 18)}${L(0, 18, 0, 30)}`;
    }
    case "res":
      return `${L(0, -30, 0, -18)}<path d="M0,-18 l6,3 l-12,6 l12,6 l-12,6 l12,6 l-6,3" fill="none"/>${L(0, 18, 0, 30)}`;
    case "cap":
      return `${L(0, -30, 0, -4)}${L(-12, -4, 12, -4)}${L(-12, 4, 12, 4)}${L(0, 4, 0, 30)}`;
    case "ind":
      return `${L(0, -30, 0, -16)}<path d="M0,-16 a5,4 0 0 1 0,8 a5,4 0 0 1 0,8 a5,4 0 0 1 0,8 a5,4 0 0 1 0,8" fill="none"/>${L(0, 16, 0, 30)}`;
    case "vsource":
    case "port":
    case "bsource":
      return `${L(0, -30, 0, -14)}<circle cx="0" cy="0" r="14" fill="none"/>${L(0, 14, 0, 30)}<text x="0" y="-3" font-size="10" text-anchor="middle" stroke="none" fill="${ink}">+</text><text x="0" y="10" font-size="10" text-anchor="middle" stroke="none" fill="${ink}">−</text>`;
    case "isource":
      return `${L(0, -30, 0, -14)}<circle cx="0" cy="0" r="14" fill="none"/>${L(0, 14, 0, 30)}${L(0, 8, 0, -7)}<path d="M0,-9 l-4,6 h8 z" fill="${ink}"/>`;
    case "iprobe":
      return `${L(-30, 0, 30, 0)}<circle cx="0" cy="0" r="9" fill="none"/>`;
    case "opamp":
      return `<path d="M-22,-22 L26,0 L-22,22 Z" fill="none"/>${L(-30, -10, -22, -10)}${L(-30, 10, -22, 10)}${L(26, 0, 30, 0)}<text x="-17" y="-6" font-size="10" stroke="none" fill="${ink}">+</text><text x="-17" y="14" font-size="10" stroke="none" fill="${ink}">−</text>`;
    case "gnd":
      return `${L(0, 0, 0, 8)}${L(-12, 8, 12, 8)}${L(-7, 13, 7, 13)}${L(-2, 18, 2, 18)}`;
    case "vdd":
      return `${L(0, 0, 0, -10)}${L(-12, -10, 12, -10)}`;
    case "pin": {
      if (part.dir === "out") return `<path d="M0,0 h8 l8,-7 h14 v14 h-14 l-8,-7" fill="none"/>`;
      if (part.dir === "inout") return `<path d="M-16,0 l6,-7 h20 l6,7 l-6,7 h-20 z" fill="none"/>`;
      if (part.dir === "power") return `${L(0, 0, 0, -10)}<path d="M-8,-10 h16 l-8,-9 z" fill="none"/>`;
      if (part.dir === "ground") return `${L(0, 0, 0, 10)}<path d="M-8,10 h16 l-8,9 z" fill="none"/>`;
      return `<path d="M0,0 h-8 l-8,-7 h-14 v14 h14 l8,-7" fill="none"/>`;
    }
    case "label":
      return `${L(0, 0, 0, -4)}`;
    case "noconn":
      return `${L(-6, -6, 6, 6)}${L(-6, 6, 6, -6)}`;
    case "mutual":
      // Two coupled coils with the coupling bars between them.
      return `<path d="M-16,-12 a4,3 0 0 1 0,8 a4,3 0 0 1 0,8 a4,3 0 0 1 0,8" fill="none"/><path d="M16,-12 a4,3 0 0 0 0,8 a4,3 0 0 0 0,8 a4,3 0 0 0 0,8" fill="none"/>${L(-3, -12, -3, 12)}${L(3, -12, 3, 12)}`;
    default: {
      // Boxes for blocks, Verilog, controlled sources, switches, lines...
      const b = safePartBox({ ...part, x: 0, y: 0, rot: 0, flip: false }, env, { x1: -30, y1: -20, x2: 30, y2: 20 });
      const pins = localPins(part, env);
      const inset = (x: number, lo: number, hi: number) => Math.max(lo + 10, Math.min(hi - 10, x));
      const bx1 = pins.some((p) => p.x <= b.x1) ? b.x1 + 20 : b.x1;
      const bx2 = pins.some((p) => p.x >= b.x2) ? b.x2 - 20 : b.x2;
      const stubs = pins.map((p) => (p.x <= bx1 ? L(p.x, p.y, bx1, p.y) : p.x >= bx2 ? L(p.x, p.y, bx2, p.y) : L(p.x, p.y, p.x, inset(p.y, b.y1, b.y2)))).join("");
      const pinText = pins.map((p) => `<text x="${p.x <= bx1 ? bx1 + 3 : p.x >= bx2 ? bx2 - 3 : p.x}" y="${p.y + 3}" font-size="8" text-anchor="${p.x <= bx1 ? "start" : p.x >= bx2 ? "end" : "middle"}" stroke="none" fill="${ink}">${esc(p.name)}</text>`).join("");
      return `<rect x="${bx1}" y="${b.y1}" width="${bx2 - bx1}" height="${b.y2 - b.y1}" fill="none" rx="3"/>${stubs}${pinText}`;
    }
  }
}

/** Short value text shown beside a part. */
function partValue(part: Part, env: Env): string {
  if (part.kind === "device") {
    const p = part.params ?? {};
    const e = part.paramExprs ?? {};
    const w = e.w ?? (p.w !== undefined ? String(Number(p.w.toPrecision(3))) : "");
    const l = e.l ?? (p.l !== undefined ? String(Number(p.l.toPrecision(3))) : "");
    const mult = (p.nf && p.nf > 1 ? ` nf=${p.nf}` : "") + (p.m && p.m > 1 ? ` m=${p.m}` : "");
    return w || l ? `${w}/${l}${mult}` : (part.device ?? "");
  }
  if (part.kind === "res") return part.valueExpr ?? eng(part.value ?? 1e3, "Ω");
  if (part.kind === "cap") return part.valueExpr ?? eng(part.value ?? 1e-12, "F");
  if (part.kind === "ind") return part.valueExpr ?? eng(part.value ?? 1e-9, "H");
  if (part.kind === "vsource" || part.kind === "isource" || part.kind === "port") {
    const u = part.kind === "isource" ? "A" : "V";
    const lv = (v: number | { supply: string }) => (typeof v === "number" ? eng(v, u) : `${env.pdk.supplies[v.supply === "default" ? env.pdk.defaultSupply : v.supply]?.nominal ?? "VDD"} V`);
    const w = part.wave;
    const base = !w ? "" : w.type === "dc" ? (part.dcExpr?.trim() || lv(w.v)) : w.type === "pulse" ? `pulse ${lv(w.v2)}` : w.type === "sine" ? `sin ${eng(w.freq, "Hz")}` : "pwl";
    return `${base}${part.ac ? " ac" : ""}`;
  }
  if (part.kind === "block") return env.project.cells.find((c) => c.id === part.cell)?.name ?? "block";
  if (part.kind === "opamp") return `A=${eng(part.gain ?? 0)}`;
  if (part.kind === "sparam") return part.touchstoneName ?? (part.touchstone ? `${part.ports ?? 2}-port` : "no file");
  if (part.kind === "mutual") return `k=${part.k ?? 0.7} (${part.l1 || "?"}, ${part.l2 || "?"})`;
  if (part.kind === "tline") return `${part.z0 ?? 50} Ω ${eng(part.td ?? 1e-9, "s")}`;
  return "";
}

/** A crisp SVG schematic of a cell: parts, pin stubs, wires, junctions, net labels and badges. */
export function renderSchematicSvg(cell: Cell, env: Env, opts: SchematicSvgOptions = {}): string {
  const T = THEMES[opts.theme ?? "dark"];
  const conn = connectivity(cell, env);
  const hiDev = new Set((opts.highlightDevices ?? []).map((s) => s.toLowerCase()));
  const hiNet = new Set((opts.highlightNets ?? []).map((s) => s.toLowerCase()));
  const ops = opts.op ? (opts.op instanceof Map ? opts.op : new Map(opts.op.map((o) => [o.path, o]))) : null;
  const lintBy = new Map<string, "error" | "warning">();
  for (const f of opts.lint?.findings ?? []) {
    if (f.severity === "info") continue;
    for (const d of [f.device, ...(f.devices ?? [])]) {
      if (!d) continue;
      const k = d.toLowerCase();
      if (lintBy.get(k) !== "error") lintBy.set(k, f.severity);
    }
  }

  // Bounds.
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  const grow = (b: { x1: number; y1: number; x2: number; y2: number }) => {
    x1 = Math.min(x1, b.x1);
    y1 = Math.min(y1, b.y1);
    x2 = Math.max(x2, b.x2);
    y2 = Math.max(y2, b.y2);
  };
  for (const p of cell.parts) {
    grow(safePartBox(p, env, { x1: p.x - 20, y1: p.y - 20, x2: p.x + 20, y2: p.y + 20 }));
  }
  // Names and sizes where the canvas writes them: beside each symbol, moved clear of other
  // symbols, wires, net labels and other names (core/model/label-place.ts). Inter's advance is
  // about 0.56 of its size.
  const measure = (text: string, small: boolean) => text.length * (small ? 9 : 10) * 0.56;
  const boxOf = (p: Part) => safePartBox(p, env, { x1: p.x - 20, y1: p.y - 20, x2: p.x + 20, y2: p.y + 20 });
  const { items, others } = labelInputs(cell.parts, env, boxOf, measure);
  const places = placeLabels(items, others, cell.wires, measure);
  for (const w of cell.wires) grow({ x1: Math.min(w.x1, w.x2), y1: Math.min(w.y1, w.y2), x2: Math.max(w.x1, w.x2), y2: Math.max(w.y1, w.y2) });
  // A name moved out past the outermost symbol stays in the picture.
  for (const pl of places.values()) grow(pl.box);
  if (!Number.isFinite(x1)) {
    x1 = 0;
    y1 = 0;
    x2 = 200;
    y2 = 120;
  }
  const pad = 50;
  x1 -= pad;
  y1 -= pad;
  x2 += pad + 30;
  y2 += pad;
  const vw = x2 - x1;
  const vh = y2 - y1;
  const width = opts.width ?? Math.min(1600, Math.max(480, Math.round(vw * 1.2)));
  const height = opts.height ?? Math.round((width * vh) / vw);
  const size = opts.pageWidthMm ? `width="${r1(opts.pageWidthMm)}mm" height="${r1((opts.pageWidthMm * vh) / vw)}mm"` : `width="${width}" height="${height}"`;

  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x1} ${y1} ${vw} ${vh}" ${size} font-family="Inter, ui-sans-serif, system-ui, sans-serif" text-rendering="geometricPrecision" shape-rendering="geometricPrecision">`);
  out.push(`<title>${esc(cell.name)} schematic</title>`);
  out.push(`<rect x="${x1}" y="${y1}" width="${vw}" height="${vh}" fill="${T.bg}"/>`);
  // Dot grid every 50 units, kept light.
  if (opts.grid ?? opts.theme !== "print") {
    out.push(`<g fill="${T.grid}">`);
    for (let gx = Math.ceil(x1 / 50) * 50; gx <= x2; gx += 50) for (let gy = Math.ceil(y1 / 50) * 50; gy <= y2; gy += 50) out.push(`<circle cx="${gx}" cy="${gy}" r="1.2"/>`);
    out.push(`</g>`);
  }

  // Wires (buses thicker) and junctions.
  out.push(`<g stroke-linecap="round" fill="none">`);
  const degree = new Map<string, number>();
  for (const w of cell.wires) {
    const net = conn.byWire.get(w.id);
    const hot = net && hiNet.has(net.name.toLowerCase());
    const bus = (net?.width ?? 1) > 1;
    out.push(`<line x1="${w.x1}" y1="${w.y1}" x2="${w.x2}" y2="${w.y2}" stroke="${hot ? T.accent : T.wire}" stroke-width="${hot ? 4 : bus ? 3.5 : 1.6}"/>`);
    for (const k of [`${w.x1},${w.y1}`, `${w.x2},${w.y2}`]) degree.set(k, (degree.get(k) ?? 0) + 1);
  }
  for (const p of cell.parts) for (const pin of partPins(p, env)) {
    const k = `${pin.x},${pin.y}`;
    if (degree.has(k)) degree.set(k, degree.get(k)! + 1);
  }
  out.push(`</g>`);
  out.push(`<g fill="${T.wire}">`);
  for (const [k, n] of degree) if (n >= 3) {
    const [jx, jy] = k.split(",").map(Number);
    out.push(`<circle cx="${jx}" cy="${jy}" r="3.2"/>`);
  }
  out.push(`</g>`);

  const sideText = (part: Part, at: [number, number], text: string, size: number, fill: string, weight: string) => {
    const p = toWorld(part, at[0], at[1]);
    const dx = p.x - part.x;
    const anchor = Math.abs(dx) < 4 ? "middle" : dx > 0 ? "start" : "end";
    return `<text x="${p.x}" y="${p.y}" dominant-baseline="middle" font-size="${size}" fill="${fill}" font-weight="${weight}" text-anchor="${anchor}">${esc(text)}</text>`;
  };

  // Parts.
  for (const part of cell.parts) {
    const name = part.name || "";
    const lname = name.toLowerCase();
    const hot = hiDev.has(lname) || (part.kind === "label" && hiNet.has(lname));
    const ink = hot ? T.accent : part.kind === "label" ? T.label : T.ink;
    const tf = `translate(${part.x},${part.y}) rotate(${part.rot * 90})${part.flip ? " scale(-1,1)" : ""}`;
    out.push(`<g transform="${tf}" stroke="${ink}" stroke-width="${hot ? 2.6 : 1.6}" fill="none" stroke-linecap="round" stroke-linejoin="round">${symbolBody(part, env, ink)}</g>`);
    const box = safePartBox(part, env, { x1: part.x - 20, y1: part.y - 20, x2: part.x + 20, y2: part.y + 20 });
    // Texts stay upright, beside the symbol.
    if (part.kind === "label") {
      out.push(`<text x="${part.x}" y="${part.y - 8}" dominant-baseline="middle" text-anchor="middle" font-size="10" fill="${ink}" font-weight="600">${esc(name)}</text>`);
      continue;
    }
    if (part.kind === "pin") {
      const tx = part.dir === "out" ? part.x + 34 : part.dir === "in" ? part.x - 34 : part.x + 12;
      out.push(`<text x="${tx}" y="${part.y + 4}" font-size="11" fill="${ink}" font-weight="600" text-anchor="${part.dir === "in" ? "end" : "start"}">${esc(name)}</text>`);
      continue;
    }
    if (part.kind === "vdd") {
      const net = supplyNetName(part.supply, env.pdk);
      out.push(`<text x="${part.x}" y="${box.y1 - 4}" font-size="10" fill="${T.dim}" text-anchor="middle">${esc(net)}</text>`);
      continue;
    }
    if (part.kind === "gnd" || part.kind === "noconn") continue;
    const side = sideLabels(part, env);
    const place = places.get(part);
    let tx = box.x2 + (part.kind === "device" ? 24 : 4);
    let badgeY = part.y + 13;
    if (side && place) {
      out.push(sideText(part, place.at.name, side.name, 10, ink, "600"));
      if (side.sub) out.push(sideText(part, place.at.sub, side.sub, 9, T.dim, "400"));
      tx = place.box.x1 + 1;
      badgeY = place.box.y2 + 2;
    } else {
      const value = partValue(part, env);
      out.push(`<text x="${tx}" y="${part.y - 4}" font-size="11" fill="${ink}" font-weight="600">${esc(name)}</text>`);
      if (value) out.push(`<text x="${tx}" y="${part.y + 9}" font-size="9.5" fill="${T.dim}">${esc(value)}</text>`);
    }
    // Operating point badge, under the name and size.
    const op = ops?.get(name) ?? ops?.get(name.toUpperCase()) ?? ops?.get(lname);
    if (op) {
      const id = op.values.find(([k]) => /^(id|ids|ic|i)$/i.test(k))?.[1];
      const color = op.region ? REGION_COLOR[op.region] ?? T.dim : T.dim;
      const text = `${op.region ? op.region.slice(0, 3) : ""}${id !== undefined ? ` ${eng(Math.abs(id), "A")}` : ""}`.trim();
      if (text) out.push(`<g><rect x="${tx - 1}" y="${badgeY}" width="${text.length * 5.6 + 8}" height="13" rx="3" fill="${color}" opacity="0.2"/><text x="${tx + 3}" y="${badgeY + 10}" font-size="9" fill="${color}" font-weight="600">${esc(text)}</text></g>`);
    }
    const sev = lintBy.get(lname);
    if (sev) {
      const cx = (box.x1 + box.x2) / 2;
      const cy = (box.y1 + box.y2) / 2;
      const r = Math.max(box.x2 - box.x1, box.y2 - box.y1) / 2 + 8;
      out.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${sev === "error" ? T.err : T.warn}" stroke-width="2.4" stroke-dasharray="5 3"/>`);
    }
  }

  // Optional automatic net names (on the first wire of each unnamed net).
  if (opts.netNames) {
    for (const net of conn.nets) {
      if (net.named || !net.wires.length) continue;
      const w = cell.wires.find((x) => x.id === net.wires[0]);
      if (w) out.push(`<text x="${(w.x1 + w.x2) / 2 + 3}" y="${(w.y1 + w.y2) / 2 - 3}" font-size="9" fill="${T.dim}" font-style="italic">${esc(net.name)}</text>`);
    }
  }
  if (opts.caption !== false) out.push(`<text x="${x1 + 8}" y="${y1 + 16}" font-size="12" fill="${T.dim}">${esc(cell.name)} · ${esc(env.pdk.manifest.name)}</text>`);
  out.push(`</svg>`);
  return out.join("\n");
}

// ---------- plots ----------

/** A simulator plot: the app's PlotData or core's Plot. */
export interface PlotInput {
  name: string;
  vars?: { name: string; type?: string }[];
  variables?: { name: string; type?: string }[];
  data: ArrayLike<number>[];
  imag?: ArrayLike<number>[];
}

export interface PlotSvgOptions {
  /** Signals to draw (e.g. "v(out)", "out", "i(vdd)"); the first few when left out. */
  signals?: string[];
  /** Which plot of the list (index or name prefix such as "ac", "tran"); the first non-OP one by default. */
  plot?: number | string;
  title?: string;
  width?: number;
  height?: number;
  /** Logarithmic x axis (default: on for frequency sweeps). */
  xLog?: boolean;
  /** Magnitude in dB for complex data (default: on for complex). */
  yDb?: boolean;
  /** Also draw the phase (degrees) of complex data on a second panel. */
  phase?: boolean;
  theme?: Theme;
  maxTraces?: number;
}

const TRACE_COLORS = ["#5fb3ff", "#ff7ab6", "#3ddc84", "#ffcf5c", "#b18cff", "#ff8f40", "#4dd0e1", "#e57373"];

function niceTicks(lo: number, hi: number, n = 6): number[] {
  if (!(hi > lo)) return [lo];
  const span = hi - lo;
  const raw = span / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= n) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}

const unitOfVar = (name: string, type?: string): string => {
  const n = name.toLowerCase();
  if (type === "time" || n === "time") return "s";
  if (type === "frequency" || n === "frequency") return "Hz";
  if (n.startsWith("v(") || type === "voltage") return "V";
  if (n.startsWith("i(") || n.includes("#branch") || type === "current") return "A";
  return "";
};

function pickPlot(plots: PlotInput[], which?: number | string): PlotInput | undefined {
  if (typeof which === "number") return plots[which];
  if (typeof which === "string") {
    const w = which.toLowerCase();
    const alias: Record<string, RegExp> = { tran: /transient/i, ac: /^ac|stability/i, dc: /^dc/i, noise: /noise/i, op: /operating/i, stb: /stability/i, sp: /^sp|s-param/i };
    return plots.find((p) => (alias[w] ? alias[w].test(p.name) : p.name.toLowerCase().startsWith(w)));
  }
  return plots.find((p) => !/operating point/i.test(p.name) && (p.data[0]?.length ?? 0) > 1) ?? plots[0];
}

/** Multi-trace transient / DC / Bode / spectrum plot with axes, grid, ticks, legend and units. */
export function renderPlotSvg(plots: PlotInput[] | PlotInput, opts: PlotSvgOptions = {}): string {
  const T = THEMES[opts.theme ?? "dark"];
  const list = Array.isArray(plots) ? plots : [plots];
  const plot = pickPlot(list, opts.plot);
  const width = opts.width ?? 760;
  const panels = 1 + (opts.phase ? 1 : 0);
  const height = opts.height ?? (panels === 2 ? 520 : 380);
  const head = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="Inter, ui-sans-serif, system-ui, sans-serif"><rect width="${width}" height="${height}" fill="${T.bg}"/>`;
  if (plot && (plot.data[0]?.length ?? 0) < 2) return `${head}<text x="${width / 2}" y="${height / 2}" fill="${T.dim}" text-anchor="middle" font-size="14">${esc(plot.name)} has a single point — enable tran, dc or ac to get a curve.</text></svg>`;
  if (!plot || !plot.data.length) return `${head}<text x="${width / 2}" y="${height / 2}" fill="${T.dim}" text-anchor="middle" font-size="14">No data to plot — run a simulation first.</text></svg>`;
  const vars = plot.vars ?? plot.variables ?? [];
  const x = plot.data[0];
  const xName = vars[0]?.name ?? "x";
  const xUnit = unitOfVar(xName, vars[0]?.type);
  const complex = !!plot.imag && plot.imag.some((col, i) => i > 0 && col && Array.from(col).some((v) => v !== 0));
  const isFreq = xUnit === "Hz";
  const xLog = opts.xLog ?? (isFreq && x.length > 1 && x[0] > 0);
  const yDb = opts.yDb ?? complex;

  const want = (opts.signals ?? []).map((s) => s.toLowerCase());
  const resolve = (s: string): number => {
    const cands = [s, `v(${s})`, s.replace(/^v\((.*)\)$/, "$1")];
    return vars.findIndex((v, i) => i > 0 && cands.includes(v.name.toLowerCase()));
  };
  let idx = want.map(resolve).filter((i) => i > 0);
  if (!idx.length) {
    const user = vars.map((v, i) => ({ v, i })).filter(({ v, i }) => i > 0 && !/#|@|\.(?!.*\))/.test(v.name));
    const pref = user.filter(({ v }) => /^v\(/i.test(v.name));
    idx = (pref.length ? pref : user).slice(0, opts.maxTraces ?? 6).map(({ i }) => i);
  }
  const missing = want.filter((s) => resolve(s) <= 0);

  const traces = idx.map((i, k) => {
    const re = plot.data[i];
    const im = plot.imag?.[i];
    const ys: number[] = [];
    const ph: number[] = [];
    let unwrap = 0;
    let lastPh: number | null = null;
    for (let j = 0; j < x.length; j++) {
      const a = re[j] ?? NaN;
      const b = im?.[j] ?? 0;
      const mag = complex ? Math.hypot(a, b) : a;
      ys.push(complex && yDb ? 20 * Math.log10(Math.max(mag, 1e-30)) : mag);
      let p = (Math.atan2(b, a) * 180) / Math.PI + unwrap;
      if (lastPh !== null) {
        while (p - lastPh > 180) (p -= 360), (unwrap -= 360);
        while (p - lastPh < -180) (p += 360), (unwrap += 360);
      }
      lastPh = p;
      ph.push(p);
    }
    return { name: vars[i].name, unit: complex && yDb ? "dB" : unitOfVar(vars[i].name, vars[i].type), ys, ph, color: TRACE_COLORS[k % TRACE_COLORS.length] };
  });

  const m = { l: 70, r: 20, t: 34, b: 46 };
  const legendH = Math.ceil(traces.length / 3) * 16 + 6;
  const plotW = width - m.l - m.r;
  const panelH = (height - m.t - m.b - legendH - (panels - 1) * 30) / panels;
  const xs = Array.from(x);
  let xlo = Math.min(...xs.filter((v) => !xLog || v > 0));
  let xhi = Math.max(...xs);
  if (!(xhi > xlo)) xhi = xlo + 1;
  const fx = (v: number) => m.l + (xLog ? (Math.log10(v) - Math.log10(xlo)) / (Math.log10(xhi) - Math.log10(xlo)) : (v - xlo) / (xhi - xlo)) * plotW;

  const out: string[] = [head];
  out.push(`<text x="${m.l}" y="20" fill="${T.ink}" font-size="14" font-weight="600">${esc(opts.title ?? plot.name)}</text>`);

  const panel = (top: number, series: { ys: number[]; color: string }[], unit: string, label: string) => {
    let lo = Infinity, hi = -Infinity;
    for (const s of series) for (const v of s.ys) if (Number.isFinite(v)) (lo = Math.min(lo, v)), (hi = Math.max(hi, v));
    if (!Number.isFinite(lo)) (lo = 0), (hi = 1);
    if (hi - lo < 1e-15 * Math.max(1, Math.abs(hi))) {
      const d = Math.abs(hi) * 0.05 || 1;
      lo -= d;
      hi += d;
    }
    const padY = (hi - lo) * 0.06;
    lo -= padY;
    hi += padY;
    const fy = (v: number) => top + panelH - ((v - lo) / (hi - lo)) * panelH;
    out.push(`<rect x="${m.l}" y="${top}" width="${plotW}" height="${panelH}" fill="none" stroke="${T.grid}"/>`);
    for (const t of niceTicks(lo, hi)) {
      const y = r1(fy(t));
      out.push(`<line x1="${m.l}" y1="${y}" x2="${m.l + plotW}" y2="${y}" stroke="${T.grid}"/><text x="${m.l - 6}" y="${y + 4}" fill="${T.axis}" font-size="10" text-anchor="end">${esc(eng(t, unit === "dB" || unit === "°" ? "" : unit))}</text>`);
    }
    out.push(`<text transform="translate(16,${top + panelH / 2}) rotate(-90)" fill="${T.axis}" font-size="11" text-anchor="middle">${esc(label)}</text>`);
    // x grid
    const xt = xLog ? (() => {
      const t: number[] = [];
      for (let e = Math.floor(Math.log10(xlo)); e <= Math.ceil(Math.log10(xhi)); e++) if (10 ** e >= xlo * 0.999 && 10 ** e <= xhi * 1.001) t.push(10 ** e);
      return t.length >= 2 ? t : [xlo, xhi];
    })() : niceTicks(xlo, xhi, 8);
    for (const t of xt) {
      const xx = r1(fx(t));
      out.push(`<line x1="${xx}" y1="${top}" x2="${xx}" y2="${top + panelH}" stroke="${T.grid}"/>`);
      if (top + panelH + m.b + legendH >= height - 1 || panels === 1 || top > m.t) out.push(`<text x="${xx}" y="${top + panelH + 14}" fill="${T.axis}" font-size="10" text-anchor="middle">${esc(eng(t, xUnit))}</text>`);
    }
    for (const s of series) {
      const pts: string[] = [];
      const step = Math.max(1, Math.floor(xs.length / 2000));
      for (let j = 0; j < xs.length; j += step) {
        if (xLog && xs[j] <= 0) continue;
        const v = s.ys[j];
        if (!Number.isFinite(v)) continue;
        pts.push(`${r1(fx(xs[j]))},${r1(fy(v))}`);
      }
      if (pts.length) out.push(`<polyline points="${pts.join(" ")}" fill="none" stroke="${s.color}" stroke-width="1.8" stroke-linejoin="round"/>`);
    }
  };
  const unit = traces[0]?.unit ?? "";
  panel(m.t, traces, unit, unit === "dB" ? "Magnitude (dB)" : unit ? `${unit === "V" ? "Voltage" : unit === "A" ? "Current" : "Value"} (${unit})` : "Value");
  if (opts.phase && complex) panel(m.t + panelH + 30, traces.map((t) => ({ ys: t.ph, color: t.color })), "°", "Phase (°)");
  out.push(`<text x="${m.l + plotW / 2}" y="${height - legendH - 8}" fill="${T.axis}" font-size="11" text-anchor="middle">${esc(xName === "frequency" ? "Frequency (Hz)" : xName === "time" ? "Time (s)" : `${xName}${xUnit ? ` (${xUnit})` : ""}`)}</text>`);
  traces.forEach((t, k) => {
    const lx = m.l + (k % 3) * (plotW / 3);
    const ly = height - legendH + 8 + Math.floor(k / 3) * 16;
    out.push(`<line x1="${lx}" y1="${ly}" x2="${lx + 18}" y2="${ly}" stroke="${t.color}" stroke-width="3"/><text x="${lx + 24}" y="${ly + 4}" fill="${T.ink}" font-size="11">${esc(t.name)}${complex && yDb ? " (dB)" : ""}</text>`);
  });
  if (missing.length) out.push(`<text x="${width - m.r}" y="20" fill="${T.warn}" font-size="11" text-anchor="end">not in results: ${esc(missing.join(", "))}</text>`);
  out.push(`</svg>`);
  return out.join("\n");
}

// ---------- layout ----------

export interface LayoutSvgOptions {
  drc?: DrcViolation[];
  ratsnest?: RatsnestLine[];
  width?: number;
  height?: number;
  theme?: Theme;
  /** Layers to hide (e.g. ["NIMP", "PIMP"]). */
  hide?: LayerName[];
  /** Draw device names over their outlines (default true). */
  deviceNames?: boolean;
  /** Crop to this window (µm: x1, y1, x2, y2) instead of the whole cell. */
  viewportUm?: [number, number, number, number];
  /** Crop to this box (nm) grown by `marginUm` (default 2 µm); `viewportUm` wins when both are given. */
  focusBox?: LBox;
  marginUm?: number;
  /** Nets to highlight: their shapes are drawn bold, the rest dimmed. */
  highlightNets?: string[];
  /** Number each DRC marker and write its rule beside it (default: on when cropped). */
  drcCallouts?: boolean;
}

/** The window (nm) a layout SVG shows: the crop asked for, else the cell. */
export function layoutSvgWindow(layout: LayoutCell, opts: Pick<LayoutSvgOptions, "viewportUm" | "focusBox" | "marginUm"> = {}): LBox | null {
  if (opts.viewportUm) {
    const [a, b, c, d] = opts.viewportUm.map((v) => Math.round(v * 1000));
    return { x1: Math.min(a, c), y1: Math.min(b, d), x2: Math.max(a, c), y2: Math.max(b, d) };
  }
  if (opts.focusBox) {
    const m = Math.round((opts.marginUm ?? 2) * 1000);
    return { x1: opts.focusBox.x1 - m, y1: opts.focusBox.y1 - m, x2: opts.focusBox.x2 + m, y2: opts.focusBox.y2 + m };
  }
  return null;
}

const LAYER_ALPHA: Partial<Record<string, number>> = { well: 0.18, implant: 0.12, diff: 0.55, poly: 0.6, metal: 0.45, cut: 0.9, marker: 0.15 };

/** Multi-layer SVG of a layout: rectangles in PDK layer order, labels, pins, DRC markers and ratsnest. */
export function renderLayoutSvg(top: LayoutCell, opts: LayoutSvgOptions = {}): string {
  // A cell that places others is drawn with their shapes and devices in place; the pins and labels stay the top cell's.
  const layout: LayoutCell = top.refs?.length ? { ...flattenLayout(top), name: top.name, pins: top.pins, labels: top.labels } : top;
  const T = THEMES[opts.theme ?? "dark"];
  const hide = new Set(opts.hide ?? []);
  const crop = layoutSvgWindow(layout, opts);
  const bb: LBox = crop ?? (layout.shapes.length || layout.pins.length ? layout.bbox : { x1: 0, y1: 0, x2: 1000, y2: 1000 });
  const spanX = Math.max(1, bb.x2 - bb.x1);
  const spanY = Math.max(1, bb.y2 - bb.y1);
  const pad = crop ? 0 : Math.max(spanX, spanY) * 0.06;
  const seen = (b: LBox) => !crop || (b.x1 < crop.x2 && crop.x1 < b.x2 && b.y1 < crop.y2 && crop.y1 < b.y2);
  const hl = new Set((opts.highlightNets ?? []).map((n) => n.toLowerCase()));
  const callouts = opts.drcCallouts ?? !!crop;
  const vx = bb.x1 - pad;
  const vy = bb.y1 - pad;
  const vw = spanX + 2 * pad;
  const vh = spanY + 2 * pad;
  const width = opts.width ?? 800;
  // Layout y grows upwards: mirror it, everything is written in nm with a flipped group.
  const fy = (y: number) => vy + vh - (y - vy);
  const u = vw / width; // nm per pixel, for stroke widths and text sizes
  const order = new Map(LAYERS.map((l, i) => [l.name, i]));
  const byLayer = new Map<LayerName, typeof layout.shapes>();
  for (const s of layout.shapes) {
    if (hide.has(s.layer) || !seen(s)) continue;
    let list = byLayer.get(s.layer);
    if (!list) {
      list = [];
      byLayer.set(s.layer, list);
    }
    list.push(s);
  }
  const layers = [...byLayer.keys()].sort((a, b) => (order.get(a) ?? 99) - (order.get(b) ?? 99));
  // The legend gets a band of its own above the drawing, so it never covers a shape.
  const legendRows = Math.ceil(layers.length / 6);
  const band = legendRows ? (legendRows * 14 + 8) * u : 0;
  const viewTop = vy - band;
  const height = opts.height ?? Math.max(200, Math.min(1400, Math.round((width * (vh + band)) / vw)));
  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vx} ${viewTop} ${vw} ${vh + band}" width="${width}" height="${height}" font-family="Inter, ui-sans-serif, system-ui, sans-serif">`);
  out.push(`<title>${esc(layout.name)} layout</title>`);
  out.push(`<rect x="${vx}" y="${viewTop}" width="${vw}" height="${vh + band}" fill="${T.bg}"/>`);
  if (crop) out.push(`<clipPath id="lw-crop"><rect x="${vx}" y="${vy}" width="${vw}" height="${vh}"/></clipPath><g clip-path="url(#lw-crop)">`);
  for (const name of layers) {
    const def = LAYERS.find((l) => l.name === name);
    const color = def?.color ?? "#888";
    const alpha = LAYER_ALPHA[def?.kind ?? "metal"] ?? 0.4;
    out.push(`<g data-layer="${name}" fill="${color}" fill-opacity="${hl.size ? r1(alpha * 0.35 * 100) / 100 : alpha}" stroke="${color}" stroke-width="${r1(u * 0.8)}">`);
    for (const s of byLayer.get(name)!) {
      const w = s.x2 - s.x1;
      const h = s.y2 - s.y1;
      if (w <= 0 || h <= 0) continue;
      const lit = hl.size && s.net && hl.has(s.net.toLowerCase());
      out.push(`<rect x="${s.x1}" y="${fy(s.y2)}" width="${w}" height="${h}"${s.net ? ` data-net="${esc(s.net)}"` : ""}${lit ? ` data-highlight="1" fill-opacity="${Math.min(0.9, alpha + 0.35)}" stroke="${T.accent}" stroke-width="${r1(u * 2)}"` : ""}/>`);
    }
    out.push(`</g>`);
  }
  // Pins.
  out.push(`<g fill="none" stroke="${T.ink}" stroke-width="${r1(u * 1.2)}" stroke-dasharray="${r1(u * 4)} ${r1(u * 2)}">`);
  for (const p of layout.pins) out.push(`<rect x="${p.x1}" y="${fy(p.y2)}" width="${p.x2 - p.x1}" height="${p.y2 - p.y1}"/>`);
  out.push(`</g>`);
  const fs = r1(u * 11);
  out.push(`<g fill="${T.ink}" font-size="${fs}">`);
  for (const p of layout.pins) out.push(`<text x="${(p.x1 + p.x2) / 2}" y="${fy((p.y1 + p.y2) / 2) + fs / 3}" text-anchor="middle" font-weight="600">${esc(p.name)}</text>`);
  for (const l of layout.labels) if (!layout.pins.some((p) => p.name === l.text)) out.push(`<text x="${l.x}" y="${fy(l.y)}" font-size="${r1(fs * 0.8)}" fill="${T.dim}">${esc(l.text)}</text>`);
  out.push(`</g>`);
  if (opts.deviceNames ?? true) {
    out.push(`<g fill="none" stroke="${T.dim}" stroke-width="${r1(u * 0.8)}" stroke-dasharray="${r1(u * 3)} ${r1(u * 3)}">`);
    for (const d of layout.devices) out.push(`<rect x="${d.bbox.x1}" y="${fy(d.bbox.y2)}" width="${d.bbox.x2 - d.bbox.x1}" height="${d.bbox.y2 - d.bbox.y1}"/>`);
    out.push(`</g><g fill="${T.label}" font-size="${r1(fs * 0.9)}" font-weight="600">`);
    for (const d of layout.devices) out.push(`<text x="${d.bbox.x1 + u * 3}" y="${fy(d.bbox.y2) + fs}">${esc(d.id)}</text>`);
    out.push(`</g>`);
  }
  if (opts.ratsnest?.length) {
    out.push(`<g stroke="${T.label}" stroke-width="${r1(u * 1.1)}" stroke-dasharray="${r1(u * 5)} ${r1(u * 3)}">`);
    for (const r of opts.ratsnest) out.push(`<line x1="${r.from.x}" y1="${fy(r.from.y)}" x2="${r.to.x}" y2="${fy(r.to.y)}" data-net="${esc(r.net)}"/>`);
    out.push(`</g>`);
  }
  if (opts.drc?.length) {
    out.push(`<g stroke="${T.err}" fill="${T.err}" fill-opacity="0.15" stroke-width="${r1(u * 1.6)}">`);
    opts.drc.forEach((v, i) => {
      const b = v.bbox;
      if (!seen({ x1: b.x1 - 1, y1: b.y1 - 1, x2: b.x2 + 1, y2: b.y2 + 1 })) return;
      const m = u * 4;
      out.push(`<rect x="${b.x1 - m}" y="${fy(b.y2) - m}" width="${b.x2 - b.x1 + 2 * m}" height="${b.y2 - b.y1 + 2 * m}" data-rule="${esc(v.rule)}" data-index="${i}"/><line x1="${b.x1 - m}" y1="${fy(b.y2) - m}" x2="${b.x2 + m}" y2="${fy(b.y1) + m}"/><line x1="${b.x1 - m}" y1="${fy(b.y1) + m}" x2="${b.x2 + m}" y2="${fy(b.y2) - m}"/>`);
      if (callouts) out.push(`<text x="${b.x2 + m * 1.5}" y="${fy(b.y2) - m}" font-size="${r1(u * 11)}" stroke="none" fill-opacity="1" font-weight="600" data-callout="${i}">#${i} ${esc(v.rule)} ${esc(v.layer)}</text>`);
    });
    out.push(`</g>`);
  }
  if (crop) out.push(`</g>`);
  // Legend of layers in use, in screen pixels.
  const lg = layers.map((n) => `<g><rect width="${r1(u * 10)}" height="${r1(u * 10)}" fill="${LAYERS.find((l) => l.name === n)?.color}"/><text x="${r1(u * 13)}" y="${r1(u * 9)}" font-size="${r1(u * 10)}" fill="${T.ink}">${n}</text></g>`);
  lg.forEach((g, i) => out.push(`<g transform="translate(${r1(vx + u * 8 + (i % 6) * u * 72)},${r1(viewTop + u * 6 + Math.floor(i / 6) * u * 14)})">${g}</g>`));
  const wUm = (spanX / 1000).toFixed(2);
  const hUm = (spanY / 1000).toFixed(2);
  out.push(`<text x="${vx + vw - u * 8}" y="${vy + vh - u * 8}" text-anchor="end" font-size="${r1(u * 11)}" fill="${T.dim}">${esc(layout.name)} · ${crop ? `window ${(bb.x1 / 1000).toFixed(2)},${(bb.y1 / 1000).toFixed(2)} – ${(bb.x2 / 1000).toFixed(2)},${(bb.y2 / 1000).toFixed(2)} µm` : `${wUm} × ${hUm} µm`} · ${layout.devices.length} devices${opts.drc ? ` · ${opts.drc.length} DRC` : ""}</text>`);
  out.push(`</svg>`);
  return out.join("\n");
}

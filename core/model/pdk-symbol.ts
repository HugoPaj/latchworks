// Symbols a PDK package ships for its devices (docs/pdk-package-format.md, "Symbols"). Pure.
//
// A device names one with `symbol`; the package holds it in `symbols` (pdk.json), or as a file
// `symbols/<name>.json` or an xschem symbol `symbols/<name>.sym` beside pdk.json, which the
// loaders read into `symbols` (core/pdk-node.ts, the desktop app's sim/pdk.rs). A device without
// one is drawn from its kind as before. Every consumer goes through `deviceSymbol`: the pins
// (connectivity, the netlist's wiring, xschem export), the outline (selection, label placement),
// the shapes (the canvas, the SVG an agent sees) and the text slots (the name and the size).

import type { Pdk, PdkDevice } from "../pdk.ts";
import type { SymbolShape } from "./types.ts";

/** A symbol as the package gives it, in the editor's units (the 10-unit grid; a MOSFET is 60 tall). */
export interface PdkSymbolDef {
  /** The drawing, in the symbol's own coordinates (y down), as a custom block symbol's. */
  shapes: SymbolShape[];
  /** Each pin's anchor, where wires end: by the device's pin name (or its role), on the 10-unit grid. */
  pins: { name: string; x: number; y: number }[];
  /** The outline used for selection and to keep labels off it; the shapes' and pins' extent when left out. */
  box?: [number, number, number, number];
  /** Where the instance name and the size line (`display`) are written. */
  text?: { name?: [number, number]; value?: [number, number] };
}

/**
 * An entry of `Pdk.symbols`: a symbol, or an xschem `.sym` file's text read as one; a loader
 * keeps a file it could not parse as `{error, file}`, so `pdk check` names it.
 */
export type PdkSymbolSource = PdkSymbolDef | { xschem: string; file?: string } | { error: string; file?: string };

/** A device's symbol with its pins under the device's own pin names. */
export interface DeviceSymbol {
  name: string;
  shapes: SymbolShape[];
  pins: { name: string; x: number; y: number }[];
  box: { x1: number; y1: number; x2: number; y2: number };
  text: { name?: [number, number]; value?: [number, number] };
  /** The xschem symbol file it was read from, when it was one. */
  xschem?: string;
}

const NUM = String.raw`[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?`;

/** Splits an xschem file into its elements: a letter, then words and brace blocks, the block count per letter. */
export function xschemElements(text: string): { kind: string; words: string[]; blocks: string[] }[] {
  const out: { kind: string; words: string[]; blocks: string[] }[] = [];
  let i = 0;
  const n = text.length;
  const readBlock = (): string => {
    // At '{': up to the matching '}', backslash escapes kept as the character.
    let depth = 0;
    let s = "";
    for (; i < n; i++) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < n) {
        s += text[++i];
        continue;
      }
      if (ch === "{") {
        if (depth++ > 0) s += ch;
        continue;
      }
      if (ch === "}") {
        if (--depth === 0) {
          i++;
          return s;
        }
        s += ch;
        continue;
      }
      s += ch;
    }
    return s;
  };
  while (i < n) {
    while (i < n && /\s/.test(text[i])) i++;
    if (i >= n) break;
    const kind = text[i++];
    const want = kind === "T" || kind === "C" ? 2 : 1;
    const words: string[] = [];
    const blocks: string[] = [];
    while (i < n && blocks.length < want) {
      while (i < n && /\s/.test(text[i])) i++;
      if (i >= n) break;
      if (text[i] === "{") blocks.push(readBlock());
      else {
        let w = "";
        while (i < n && !/\s/.test(text[i]) && text[i] !== "{") w += text[i++];
        words.push(w);
      }
    }
    out.push({ kind, words, blocks });
  }
  return out;
}

const attr = (block: string, key: string): string | undefined => {
  const m = new RegExp(String.raw`(?:^|\s)${key}=(?:"([^"]*)"|(\S+))`).exec(block);
  return m ? (m[1] ?? m[2]) : undefined;
};

/**
 * An xschem symbol (`.sym`) as a package symbol: its lines, boxes, polygons and arcs as the
 * drawing, its pins (`B 5` boxes) at their centres, `@name` as the name slot and the first other
 * `@…` text as the size slot. Other texts (pin letters, the model name) are left out: the editor
 * writes the name and size itself. xschem's units are the editor's (a MOSFET's drain at y = −30).
 */
export function readXschemSymbol(text: string): { symbol: PdkSymbolDef; problems: string[] } {
  const shapes: SymbolShape[] = [];
  const pins: PdkSymbolDef["pins"] = [];
  const slots: NonNullable<PdkSymbolDef["text"]> = {};
  const problems: string[] = [];
  const num = (w: string | undefined) => (w !== undefined && new RegExp(`^${NUM}$`).test(w) ? Number(w) : NaN);
  for (const el of xschemElements(text.replace(/\r/g, ""))) {
    const v = el.words.map(num);
    if (el.kind === "L" && v.length >= 5 && v.slice(1, 5).every(Number.isFinite)) shapes.push({ type: "line", x1: v[1], y1: v[2], x2: v[3], y2: v[4] });
    else if (el.kind === "B" && v.length >= 5 && v.slice(1, 5).every(Number.isFinite)) {
      const [x1, y1, x2, y2] = [Math.min(v[1], v[3]), Math.min(v[2], v[4]), Math.max(v[1], v[3]), Math.max(v[2], v[4])];
      if (v[0] === 5) {
        const name = attr(el.blocks[0] ?? "", "name");
        if (name) pins.push({ name, x: (x1 + x2) / 2, y: (y1 + y2) / 2 });
        else problems.push(`a pin box at (${x1}, ${y1}) has no name=`);
      } else shapes.push({ type: "rect", x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
    } else if (el.kind === "P" && v.length >= 2) {
      const count = v[1];
      const xy = v.slice(2, 2 + count * 2);
      if (!(count >= 2) || xy.length < count * 2 || !xy.every(Number.isFinite)) continue;
      const pts: [number, number][] = [];
      for (let k = 0; k < count; k++) pts.push([xy[2 * k], xy[2 * k + 1]]);
      const closed = pts.length > 2 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
      if (closed || attr(el.blocks[0] ?? "", "fill") === "true") shapes.push({ type: "polygon", points: closed ? pts.slice(0, -1) : pts });
      else for (let k = 1; k < pts.length; k++) shapes.push({ type: "line", x1: pts[k - 1][0], y1: pts[k - 1][1], x2: pts[k][0], y2: pts[k][1] });
    } else if (el.kind === "A" && v.length >= 6 && v.slice(1, 6).every(Number.isFinite)) {
      const [, cx, cy, r, a, b] = v;
      if (Math.abs(b) >= 360) shapes.push({ type: "circle", cx, cy, r });
      else {
        // xschem's angles run anticlockwise as seen, with y down on the sheet.
        const steps = Math.max(2, Math.ceil(Math.abs(b) / 15));
        const at = (k: number) => {
          const t = ((a + (b * k) / steps) * Math.PI) / 180;
          return [Number((cx + r * Math.cos(t)).toFixed(3)), Number((cy - r * Math.sin(t)).toFixed(3))] as const;
        };
        for (let k = 1; k <= steps; k++) {
          const [x1, y1] = at(k - 1);
          const [x2, y2] = at(k);
          shapes.push({ type: "line", x1, y1, x2, y2 });
        }
      }
    } else if (el.kind === "T" && el.blocks.length >= 1) {
      const body = el.blocks[0].trim();
      const x = num(el.words[0]);
      const y = num(el.words[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (/^@name$/i.test(body)) slots.name = [x, y];
      else if (/@/.test(body) && !slots.value && !/@(symname|spiceprefix|model|savecurrent|prefix)\b/i.test(body)) slots.value = [x, y];
    }
  }
  if (!pins.length) problems.push("it has no pins (B 5 boxes with a name=)");
  return { symbol: { shapes, pins, ...(Object.keys(slots).length ? { text: slots } : {}) }, problems };
}

const finite = (...xs: unknown[]) => xs.every((x) => typeof x === "number" && Number.isFinite(x));

/** What is wrong with a symbol as the package gives it (JSON form). */
export function symbolDefProblems(def: unknown): string[] {
  const out: string[] = [];
  if (!def || typeof def !== "object" || Array.isArray(def)) return ["it is not an object with shapes and pins"];
  const d = def as Partial<PdkSymbolDef> & Record<string, unknown>;
  if ("error" in d) return [String(d.error)];
  if ("xschem" in d) return typeof d.xschem === "string" ? readXschemSymbol(d.xschem).problems : ["xschem must be the .sym file's text"];
  if (!Array.isArray(d.pins) || !d.pins.length) out.push("pins must list at least one pin ({name, x, y})");
  else {
    const seen = new Set<string>();
    for (const p of d.pins) {
      if (!p || typeof p.name !== "string" || !p.name || !finite(p.x, p.y)) {
        out.push(`pin ${JSON.stringify(p)} needs a name and numeric x and y`);
        continue;
      }
      if (seen.has(p.name.toLowerCase())) out.push(`pin ${p.name} is listed twice`);
      seen.add(p.name.toLowerCase());
      if (p.x % 10 !== 0 || p.y % 10 !== 0) out.push(`pin ${p.name} at (${p.x}, ${p.y}) is off the 10-unit grid, so no wire can end on it`);
    }
  }
  if (!Array.isArray(d.shapes)) out.push("shapes must be a list (it may be empty)");
  else
    for (const [k, s] of d.shapes.entries()) {
      const bad = (() => {
        if (!s || typeof s !== "object") return true;
        switch (s.type) {
          case "line":
            return !finite(s.x1, s.y1, s.x2, s.y2);
          case "rect":
            return !finite(s.x, s.y, s.w, s.h);
          case "circle":
            return !finite(s.cx, s.cy, s.r);
          case "polygon":
            return !Array.isArray(s.points) || s.points.length < 2 || !s.points.every((p) => Array.isArray(p) && finite(p[0], p[1]));
          case "text":
            return !finite(s.x, s.y) || typeof s.text !== "string";
          default:
            return true;
        }
      })();
      if (bad) out.push(`shapes[${k}] is not a line, rect, circle, polygon or text with numeric coordinates`);
    }
  if (d.box !== undefined && !(Array.isArray(d.box) && d.box.length === 4 && finite(...d.box) && d.box[0] < d.box[2] && d.box[1] < d.box[3])) out.push("box must be [x1, y1, x2, y2] with x1 < x2 and y1 < y2");
  for (const k of ["name", "value"] as const) {
    const t = d.text?.[k];
    if (t !== undefined && !(Array.isArray(t) && t.length === 2 && finite(t[0], t[1]))) out.push(`text.${k} must be [x, y]`);
  }
  return out;
}

/** The symbol's drawing whatever form it came in; null when it cannot be read. */
export function symbolDef(src: PdkSymbolSource | undefined): PdkSymbolDef | null {
  if (!src || "error" in src) return null;
  if ("xschem" in src) {
    const r = readXschemSymbol(src.xschem);
    return r.symbol.pins.length ? r.symbol : null;
  }
  return symbolDefProblems(src).length ? null : src;
}

const extent = (def: PdkSymbolDef): DeviceSymbol["box"] => {
  if (def.box) return { x1: def.box[0], y1: def.box[1], x2: def.box[2], y2: def.box[3] };
  const xs: number[] = [];
  const ys: number[] = [];
  for (const s of def.shapes) {
    if (s.type === "line") xs.push(s.x1, s.x2), ys.push(s.y1, s.y2);
    else if (s.type === "rect") xs.push(s.x, s.x + s.w), ys.push(s.y, s.y + s.h);
    else if (s.type === "circle") xs.push(s.cx - s.r, s.cx + s.r), ys.push(s.cy - s.r, s.cy + s.r);
    else if (s.type === "polygon") for (const [x, y] of s.points) xs.push(x), ys.push(y);
  }
  for (const p of def.pins) xs.push(p.x), ys.push(p.y);
  return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
};

/** The symbol pin a device pin lands on: by its name, else its role, either case. */
const pinFor = (def: PdkSymbolDef, pin: PdkDevice["pins"][number]) =>
  def.pins.find((p) => p.name.toLowerCase() === pin.name.toLowerCase()) ?? def.pins.find((p) => p.name.toLowerCase() === pin.role.toLowerCase());

const memo = new WeakMap<object, Map<string, DeviceSymbol | null>>();

/**
 * The package's symbol of a device, its pins under the device's pin names; null when the device
 * names none, or names one the package lacks or cannot read, or one that leaves a device pin off
 * (it is then drawn from its kind, and `pdk check` says why). A device that names none takes the
 * symbol named after its id, when there is one (a symbols plug-in for a package: core/plugins.ts).
 */
export function deviceSymbol(pdk: Pick<Pdk, "symbols">, dev: Pick<PdkDevice, "id" | "symbol" | "pins"> | undefined): DeviceSymbol | null {
  const name = symbolNameOf(pdk, dev);
  if (!dev || !name) return null;
  let byDev = memo.get(pdk);
  if (!byDev) memo.set(pdk, (byDev = new Map()));
  const key = `${dev.id}\u0000${name}`;
  if (byDev.has(key)) return byDev.get(key)!;
  const src = pdk.symbols?.[name];
  const def = symbolDef(src);
  let out: DeviceSymbol | null = null;
  if (def) {
    const pins = dev.pins.map((p) => {
      const at = pinFor(def, p);
      return at ? { name: p.name, x: at.x, y: at.y } : null;
    });
    if (pins.every((p) => p)) {
      out = {
        name,
        shapes: def.shapes,
        pins: pins as DeviceSymbol["pins"],
        box: extent(def),
        text: def.text ?? {},
        ...(src && "xschem" in src ? { xschem: src.file ?? `${name}.sym` } : {}),
      };
    }
  }
  byDev.set(key, out);
  return out;
}

/** The symbol a device is drawn with: the one it names, else the one named after its id; undefined when neither. */
export function symbolNameOf(pdk: Pick<Pdk, "symbols">, dev: Pick<PdkDevice, "id" | "symbol"> | undefined): string | undefined {
  if (!dev) return undefined;
  if (dev.symbol) return dev.symbol;
  return pdk.symbols && Object.hasOwn(pdk.symbols, dev.id) ? dev.id : undefined;
}

/** A finding of `symbolProblems`, in `pdk check`'s terms. */
export interface SymbolProblem {
  severity: "error" | "warning";
  path: string;
  message: string;
  fix: string;
}

/** Every symbol the package holds and every device's `symbol`, checked (core/pdk-check.ts). */
export function symbolProblems(pdk: Pick<Pdk, "symbols" | "devices">): SymbolProblem[] {
  const out: SymbolProblem[] = [];
  for (const [name, src] of Object.entries(pdk.symbols ?? {})) {
    for (const m of symbolDefProblems(src))
      out.push({ severity: "error", path: `symbols.${name}`, message: `Symbol ${name}${src && typeof src === "object" && "file" in src && src.file ? ` (${src.file})` : ""}: ${m}.`, fix: "Correct the symbol (docs/pdk-package-format.md, Symbols); devices that use it are drawn from their kind until then." });
  }
  pdk.devices.forEach((dev, i) => {
    const name = symbolNameOf(pdk, dev);
    if (name === undefined) return;
    const path = dev.symbol === undefined ? `symbols.${name}` : `devices[${i}].symbol`;
    const src = pdk.symbols?.[name];
    if (!src) {
      out.push({ severity: "error", path, message: `${dev.id} names symbol ${name}, which the package does not have.`, fix: `Add symbols/${name}.json (or .sym) beside pdk.json, or an entry in "symbols".` });
      return;
    }
    const def = symbolDef(src);
    if (!def) return;
    const missing = dev.pins.filter((p) => !pinFor(def, p));
    if (missing.length)
      out.push({ severity: "error", path, message: `Symbol ${name} has no pin for ${dev.id}'s ${missing.map((p) => `${p.name} (${p.role})`).join(", ")}.`, fix: "Name each symbol pin after a device pin or its role; the device is drawn from its kind until then." });
    const extra = def.pins.filter((sp) => !dev.pins.some((p) => p.name.toLowerCase() === sp.name.toLowerCase() || p.role.toLowerCase() === sp.name.toLowerCase()));
    if (extra.length)
      out.push({ severity: "warning", path, message: `Symbol ${name} has pins ${dev.id} does not: ${extra.map((p) => p.name).join(", ")}. They are drawn but connect to nothing.`, fix: "Remove them from the symbol, or use a symbol made for this device." });
  });
  return out;
}

/** The entries the loaders add from `symbols/` files: `<name>.json` parsed, `<name>.sym` as its text. */
export function symbolsFromFiles(files: Record<string, string>, inline: Pdk["symbols"] = {}): NonNullable<Pdk["symbols"]> {
  const out: NonNullable<Pdk["symbols"]> = { ...inline };
  for (const [file, text] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const m = /^([A-Za-z0-9_.-]+)\.(json|sym)$/.exec(file);
    if (!m || m[1] in out) continue;
    if (m[2] === "sym") out[m[1]] = { xschem: text, file: `symbols/${file}` };
    else {
      try {
        out[m[1]] = JSON.parse(text) as PdkSymbolDef;
      } catch (e) {
        // Kept so `pdk check` reports it; drawing falls back to the kind.
        out[m[1]] = { error: `it is not valid JSON (${(e as Error).message})`, file: `symbols/${file}` };
      }
    }
  }
  return out;
}

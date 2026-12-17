// Reads a foundry's xschem symbol library and SPICE model files for `pdk import`
// (core/pdk-import.ts): each device symbol (`K` block: type, format, template; `B 5` pins) and
// each model file's subcircuits, models, `.lib` sections and includes. Then makes the package's
// devices (kind, pins with roles, parameters, the SPICE line from the symbol's format), its
// corners from the corner library that holds the default NMOS, and a model set for every other
// library a device needs. Pure: no file is read here.

import { parseEng } from "./format.ts";
import { readXschemSymbol, xschemElements } from "./model/pdk-symbol.ts";
import type { DeviceKind, PdkDevice, PdkParam, PinRole } from "./pdk.ts";

// ---------- xschem symbols ----------

/** `key=value` pairs of an xschem attribute block: a quoted value runs to the next unescaped quote. */
export function xschemAttrs(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  const n = block.length;
  while (i < n) {
    while (i < n && /\s/.test(block[i])) i++;
    let key = "";
    while (i < n && !/[\s=]/.test(block[i])) key += block[i++];
    if (block[i] !== "=") continue;
    i++;
    let value = "";
    if (block[i] === '"') {
      i++;
      while (i < n && block[i] !== '"') {
        if (block[i] === "\\" && i + 1 < n) i++;
        value += block[i++];
      }
      i++;
    } else while (i < n && !/\s/.test(block[i])) value += block[i++];
    if (key && !(key in out)) out[key] = value;
  }
  return out;
}

/** A device symbol of an xschem library, as `pdk import` reads it. */
export interface XschemDeviceSymbol {
  /** The file's name without `.sym`. */
  file: string;
  /** xschem's `type` (nmos, res, capacitor, vertical_npn, …), lower case. */
  type: string;
  format?: string;
  /** `template`'s attributes (the instance's defaults), keys as written. */
  template: Record<string, string>;
  /** Pins in netlist order (`sim_pinnumber` when every pin has one, else as drawn). */
  pins: { name: string; dir?: string }[];
  problems: string[];
}

/** Reads a `.sym` file's `K` block and pins. */
export function readXschemDeviceSymbol(file: string, text: string): XschemDeviceSymbol {
  const problems: string[] = [];
  let k: Record<string, string> = {};
  const pins: { name: string; dir?: string; order?: number; at: number }[] = [];
  for (const el of xschemElements(text.replace(/\r/g, ""))) {
    if (el.kind === "K" && el.blocks[0] !== undefined && !Object.keys(k).length) k = xschemAttrs(el.blocks[0]);
    else if (el.kind === "B" && el.words[0] === "5") {
      const a = xschemAttrs(el.blocks[0] ?? "");
      if (!a.name) {
        problems.push("a pin box has no name=, so it is left out");
        continue;
      }
      if (pins.some((p) => p.name.toLowerCase() === a.name.toLowerCase())) {
        problems.push(`the pin ${a.name} is drawn twice: the first is kept`);
        continue;
      }
      const order = Number(a.sim_pinnumber);
      pins.push({ name: a.name, ...(a.dir ? { dir: a.dir } : {}), ...(Number.isFinite(order) && a.sim_pinnumber !== undefined ? { order } : {}), at: pins.length });
    }
  }
  if (pins.length && pins.every((p) => p.order !== undefined)) pins.sort((a, b) => a.order! - b.order! || a.at - b.at);
  const template = xschemAttrs(k.template ?? "");
  return { file, type: (k.type ?? "").toLowerCase(), ...(k.format ? { format: k.format } : {}), template, pins: pins.map(({ name, dir }) => ({ name, ...(dir ? { dir } : {}) })), problems };
}

// ---------- SPICE model files ----------

export interface SpiceSubckt {
  name: string;
  ports: string[];
  params: Record<string, string>;
  file: string;
  /** Element lines inside it (continuations joined), for reading a diode's direction. */
  body: string[];
}

/** A `.lib` section of a file: what it includes (files, and other files' sections). */
export interface SpiceSection {
  file: string;
  name: string;
  includes: string[];
  libs: { file: string; section: string }[];
}

export interface SpiceLibrary {
  /** By lower-case name; the first definition wins. */
  subckts: Map<string, SpiceSubckt>;
  /** Top-level `.model` cards by lower-case name, with the file and the model type. */
  models: Map<string, { name: string; type: string; file: string }>;
  /** Every `.model` card's type and where (inside subcircuits too): for the plug-ins a model needs. */
  modelTypes: { name: string; type: string; file: string }[];
  sections: SpiceSection[];
  /** Files included outside any section. */
  topIncludes: Map<string, string[]>;
  problems: string[];
}

/** Model types ngspice has built in; any other `.model` type is a compiled (OSDI) model. */
const NGSPICE_TYPES = new Set(["r", "c", "l", "d", "npn", "pnp", "nmos", "pmos", "njf", "pjf", "nmf", "pmf", "nhfet", "phfet", "sw", "csw", "urc", "ltra", "txl", "cpl", "vdmos", "res", "cap", "ind", "nsoi", "psoi"]);

/** The file a `.include` or `.lib` names, as a key of the files given: by its path, else its base name. */
function fileKey(files: Iterable<string>, from: string, ref: string): string {
  const clean = ref.replace(/^["']|["']$/g, "").replace(/\\/g, "/");
  const all = [...files];
  const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/") + 1) : "";
  const joined = (dir + clean).split("/").reduce<string[]>((acc, p) => (p === ".." ? acc.slice(0, -1) : p === "." || p === "" ? acc : [...acc, p]), []).join("/");
  if (all.includes(joined)) return joined;
  const base = clean.split("/").pop()!;
  return all.find((f) => f.split("/").pop() === base) ?? clean;
}

/** SPICE text as logical lines: comments out, `+` continuations joined, CRLF and tabs read as spaces. */
function logicalLines(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.replace(/\r/g, "").split("\n")) {
    let line = raw.replace(/\t/g, " ");
    if (/^\s*\*/.test(line)) continue;
    line = line.replace(/\s[$;].*$/, "").replace(/^\s*[$;].*$/, "").trimEnd();
    if (/^\s*\+/.test(line)) {
      if (out.length) out[out.length - 1] += " " + line.replace(/^\s*\+/, "").trim();
      continue;
    }
    if (line.trim()) out.push(line.trim());
  }
  return out;
}

/** `k=v` pairs of a card, with spaces round `=` allowed and quoted or braced values kept whole. */
function cardParams(words: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of words.replace(/\s*=\s*/g, "=").matchAll(/([A-Za-z_][\w.]*)=('[^']*'|\{[^}]*\}|"[^"]*"|\S+)/g)) if (!(m[1].toLowerCase() in out)) out[m[1].toLowerCase()] = m[2];
  return out;
}

/** Reads every model file given (path → text): subcircuits, models, `.lib` sections and includes. */
export function parseSpiceLibrary(files: Record<string, string>): SpiceLibrary {
  const lib: SpiceLibrary = { subckts: new Map(), models: new Map(), modelTypes: [], sections: [], topIncludes: new Map(), problems: [] };
  const names = Object.keys(files);
  for (const [file, text] of Object.entries(files)) {
    let section: SpiceSection | null = null;
    let sub: SpiceSubckt | null = null;
    for (const line of logicalLines(text)) {
      const w = line.split(/\s+/);
      const card = w[0].toLowerCase();
      if (card === ".lib") {
        if (w.length >= 3) {
          const ref = { file: fileKey(names, file, w[1]), section: w[2] };
          if (section) section.libs.push(ref);
          else lib.topIncludes.set(file, [...(lib.topIncludes.get(file) ?? []), ref.file]);
        } else if (w.length === 2) {
          if (section) lib.problems.push(`${file}: the section ${section.name} has no .endl before .lib ${w[1]}`);
          section = { file, name: w[1], includes: [], libs: [] };
          lib.sections.push(section);
        }
      } else if (card === ".endl") section = null;
      else if (card === ".include" || card === ".inc") {
        if (!w[1]) continue;
        const key = fileKey(names, file, w.slice(1).join(" "));
        if (section) section.includes.push(key);
        else lib.topIncludes.set(file, [...(lib.topIncludes.get(file) ?? []), key]);
      } else if (card === ".subckt") {
        if (!w[1]) {
          lib.problems.push(`${file}: a .subckt has no name`);
          continue;
        }
        // Spaces round "=" (`w = 1u`) are a parameter, not ports.
        const rest = line.replace(/\s*=\s*/g, "=").split(/\s+/).slice(2);
        const firstParam = rest.findIndex((x) => x.includes("=") || x.toLowerCase() === "params:");
        const ports = (firstParam < 0 ? rest : rest.slice(0, firstParam)).filter((p) => p.toLowerCase() !== "params:");
        sub = { name: w[1], ports, params: cardParams(firstParam < 0 ? "" : rest.slice(firstParam).join(" ")), file, body: [] };
        const key = w[1].toLowerCase();
        if (lib.subckts.has(key)) {
          if (lib.subckts.get(key)!.file !== file) lib.problems.push(`${file}: the subcircuit ${w[1]} is also in ${lib.subckts.get(key)!.file}: the first is kept`);
        } else lib.subckts.set(key, sub);
      } else if (card === ".ends") sub = null;
      else if ((card === ".param" || card === ".params") && sub) Object.assign(sub.params, Object.fromEntries(Object.entries(cardParams(w.slice(1).join(" "))).filter(([k]) => !(k in sub!.params))));
      else if (card === ".model") {
        const type = (w[2] ?? "").replace(/\(.*$/, "").toLowerCase();
        if (!w[1] || !type) {
          lib.problems.push(`${file}: a .model card has no name or type`);
          continue;
        }
        lib.modelTypes.push({ name: w[1], type, file });
        if (!sub && !lib.models.has(w[1].toLowerCase())) lib.models.set(w[1].toLowerCase(), { name: w[1], type, file });
      } else if (sub && !card.startsWith(".")) sub.body.push(line);
    }
    if (section) lib.problems.push(`${file}: the section ${section.name} has no .endl`);
  }
  return lib;
}

/** Model types a library uses that ngspice does not have built in, with the files that use them. */
export function compiledModelTypes(lib: SpiceLibrary): { type: string; files: string[] }[] {
  const by = new Map<string, Set<string>>();
  for (const m of lib.modelTypes) if (!NGSPICE_TYPES.has(m.type)) by.set(m.type, (by.get(m.type) ?? new Set()).add(m.file));
  return [...by].map(([type, files]) => ({ type, files: [...files].sort() })).sort((a, b) => (a.type < b.type ? -1 : 1));
}

// ---------- corners ----------

const CORNER_OF: [RegExp, string][] = [
  [/^(tt|typ|typical|nom|nominal)$/i, "tt"],
  [/^(ff|bcs|fast|best)$/i, "ff"],
  [/^(ss|wcs|slow|worst)$/i, "ss"],
  [/^sf$/i, "sf"],
  [/^fs$/i, "fs"],
];
export const CORNER_LABELS: Record<string, string> = { tt: "Typical", ff: "Fast", ss: "Slow", sf: "Slow NMOS, fast PMOS", fs: "Fast NMOS, slow PMOS" };

/** A section's process corner ("mos_tt" → tt, "res_bcs" → ff), or null for a statistical or other one. */
export function sectionCorner(name: string): string | null {
  if (/(^|_)(mismatch|stat|mc|statistical)$/i.test(name)) return null;
  const last = name.split("_").pop() ?? name;
  return CORNER_OF.find(([re]) => re.test(last))?.[1] ?? null;
}

/** The files a section brings in, its own includes and the sections it reads, followed. */
function sectionFiles(lib: SpiceLibrary, s: SpiceSection, seen = new Set<SpiceSection>()): Set<string> {
  const out = new Set<string>();
  if (seen.has(s)) return out;
  seen.add(s);
  const follow = (f: string, depth = 0) => {
    if (out.has(f) || depth > 16) return;
    out.add(f);
    for (const g of lib.topIncludes.get(f) ?? []) follow(g, depth + 1);
  };
  for (const f of s.includes) follow(f);
  for (const ref of s.libs) {
    const t = lib.sections.find((x) => x.file === ref.file && x.name.toLowerCase() === ref.section.toLowerCase());
    if (t) for (const f of sectionFiles(lib, t, seen)) out.add(f);
  }
  return out;
}

/** A corner library: a file whose sections are process corners, and what each corner section reads. */
export interface CornerLibrary {
  file: string;
  /** Corner → section name. */
  corners: Record<string, string>;
  /** Files its corner sections read. */
  reads: Set<string>;
}

export function cornerLibraries(lib: SpiceLibrary): CornerLibrary[] {
  const by = new Map<string, CornerLibrary>();
  for (const s of lib.sections) {
    const c = sectionCorner(s.name);
    if (!c) continue;
    const cl = by.get(s.file) ?? { file: s.file, corners: {}, reads: new Set<string>() };
    cl.corners[c] ??= s.name;
    for (const f of sectionFiles(lib, s)) cl.reads.add(f);
    // A corner section that defines its models in place reads its own file.
    if ([...lib.subckts.values()].some((x) => x.file === s.file) || lib.modelTypes.some((x) => x.file === s.file)) cl.reads.add(s.file);
    by.set(s.file, cl);
  }
  return [...by.values()].sort((a, b) => (a.file < b.file ? -1 : 1));
}

// ---------- devices ----------

const KIND_OF: [RegExp, DeviceKind][] = [
  [/^nmos$/, "nmos"],
  [/^pmos$/, "pmos"],
  [/^(res|resistor)$/, "resistor"],
  [/^(capacitor|cap|moscap_[np])$/, "capacitor"],
  [/^(inductor|ind)$/, "inductor"],
  [/^diode$/, "diode"],
  [/^(npn|vertical_npn|lateral_npn)$/, "npn"],
  [/^(pnp|vertical_pnp|lateral_pnp|substrate_pnp)$/, "pnp"],
];

/** Template attributes that are xschem's own, never a device parameter. */
const NOT_PARAMS = new Set(["name", "model", "device", "spiceprefix", "body", "value", "footprint", "savecurrent", "lvs_model", "lvs_ignore", "spice_ignore", "symname", "prefix"]);

const LABELS: Record<string, string> = { w: "Width", l: "Length", ng: "Fingers", nf: "Fingers", m: "Multiplier", mult: "Multiplier", nx: "Count", ny: "Rows", nr: "Turns", s: "Spacing", d: "Diameter", le: "Emitter length", el: "Emitter length" };

/** A pin name the package can use: lower case, letters, digits and "_". */
const pinId = (name: string) => name.toLowerCase().replace(/!$/, "").replace(/[^a-z0-9_]/g, "_").replace(/^_+|_+$/g, "") || "pin";

const SUBSTRATE = /^(b|bn|sub|subs|substrate|body|bulk|vss|tie|gnd|vsub|s)$/i;

/** Gives each terminal (netlist order) a role for its kind, by name first, else by place; a reason when it cannot. */
function assignRoles(kind: DeviceKind, terms: { name: string; body?: boolean }[]): PinRole[] | string {
  const n = terms.length;
  const roles: (PinRole | null)[] = Array(n).fill(null);
  const named = (re: RegExp, role: PinRole) => {
    const i = terms.findIndex((t, j) => roles[j] === null && re.test(t.name));
    if (i >= 0) roles[i] = role;
  };
  const inOrder = (want: PinRole[]) => {
    for (const r of want) {
      if (roles.includes(r)) continue;
      const i = roles.indexOf(null);
      if (i >= 0) roles[i] = r;
    }
  };
  if (kind === "nmos" || kind === "pmos") {
    named(/^(d|drain)$/i, "drain");
    named(/^(g|gate)$/i, "gate");
    named(/^(s|source)$/i, "source");
    named(/^(b|bulk|body|sub|bn)$/i, "bulk");
    inOrder(["drain", "gate", "source", "bulk"]);
  } else if (kind === "npn" || kind === "pnp") {
    named(/^(c|collector)$/i, "collector");
    named(/^(b|base)$/i, "base");
    named(/^(e|emitter)$/i, "emitter");
    named(SUBSTRATE, "substrate");
    inOrder(["collector", "base", "emitter", "substrate"]);
  } else if (kind === "diode") {
    named(/^(a|anode|p|plus)$/i, "anode");
    named(/^(k|c|cathode|n|minus)$/i, "cathode");
    inOrder(["anode", "cathode", "substrate"]);
  } else {
    terms.forEach((t, j) => t.body && roles[j] === null && !roles.includes("substrate") && (roles[j] = "substrate"));
    if (kind === "inductor") named(/^(lc|ct|ctap|tap|centre|center|centretap|centertap|mid)$/i, "centretap");
    const free = () => roles.filter((r) => r === null).length;
    if (!roles.includes("substrate") && free() > 2) {
      const i = terms.map((t, j) => (roles[j] === null && SUBSTRATE.test(t.name) ? j : -1)).filter((j) => j >= 0).pop();
      if (i !== undefined) roles[i] = "substrate";
    }
    if (kind === "capacitor" && free() > 2) named(/^(w|nw|well|nwell)$/i, "bulk");
    // A third terminal of no known name is the substrate under the device (IHP's inductor.sym draws it unnamed).
    if (!roles.includes("substrate") && free() === 3) roles[roles.lastIndexOf(null)] = "substrate";
    inOrder(["plus", "minus"]);
  }
  const left = terms.filter((_, j) => roles[j] === null);
  if (left.length) return `${left.length > 1 ? "its pins" : "its pin"} ${left.map((t) => t.name).join(", ")} fit${left.length > 1 ? "" : "s"} no role of the format's ${kind}`;
  return roles as PinRole[];
}

/** The port a diode's anode is on, from the first diode element of its subcircuit joining two ports; null when none does. */
function diodeAnode(sub: SpiceSubckt | undefined): { anode: number; cathode: number } | null {
  if (!sub) return null;
  const ports = sub.ports.map((p) => p.toLowerCase());
  for (const line of sub.body) {
    const w = line.split(/\s+/);
    if (!/^d/i.test(w[0]) || w.length < 3) continue;
    const a = ports.indexOf(w[1].toLowerCase());
    const c = ports.indexOf(w[2].toLowerCase());
    if (a >= 0 && c >= 0 && a !== c) return { anode: a, cathode: c };
  }
  return null;
}

/** A value of the symbol's template as a parameter: µm when it is a length in metres (below 1 mm), else as written. */
function paramValue(key: string, raw: string): { value: number; metres: boolean } | null {
  const v = parseEng(raw.trim());
  if (v === null || !Number.isFinite(v) || Math.abs(v) > 1e12) return null;
  if (LENGTH_KEY.test(key) && v !== 0 && Math.abs(v) < 1e-3) return { value: Number((v * 1e6).toPrecision(9)), metres: true };
  return { value: v, metres: false };
}

/** Parameters that are lengths: written in metres in a symbol's template, in µm in the package. */
const LENGTH_KEY = /^(w|l|s|d|le|el|we|rw|width|length|wfeed|lfeed|wf|lf|[wl]_\w+|\w+_[wl])$/i;

/** What became of one symbol. */
export interface ImportedDevice {
  device: PdkDevice;
  /** The symbol file's text to ship, with its pins named after the device's (none when it cannot be the device's symbol). */
  symbolText?: string;
  /** Where its model is defined, when found. */
  modelFile?: string;
  /** The symbol file it was read from (without `.sym`). */
  file: string;
  /** Template attributes that name a net (`body=sub!`) → the device pin they became. */
  netAttrs: Record<string, string>;
  notes: string[];
}

export interface DeviceImport {
  devices: ImportedDevice[];
  skipped: { file: string; why: string }[];
}

/**
 * The devices of an xschem symbol library. Each symbol of a device type becomes a device: its id
 * the template's model (else `device=`, else the file's name; a second symbol of the same model
 * keeps its file's name), its pins the subcircuit's ports when the model files define it (else
 * the symbol's), roles by name and place, parameters from the template, and the SPICE line from
 * the symbol's `format`. Symbols of other types (annotators, labels, pads, ESD clamps) are skipped
 * with why.
 */
export function importDevices(symbols: Record<string, string>, lib: SpiceLibrary): DeviceImport {
  const out: DeviceImport = { devices: [], skipped: [] };
  for (const [file, text] of Object.entries(symbols).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const sym = readXschemDeviceSymbol(file, text);
    const kind = KIND_OF.find(([re]) => re.test(sym.type))?.[1];
    if (!sym.type) {
      out.skipped.push({ file, why: "it has no type= (not a device symbol)" });
      continue;
    }
    if (!kind) {
      out.skipped.push({ file, why: `its type "${sym.type}" is not a device kind of the format` });
      continue;
    }
    const notes = [...sym.problems];
    const t = sym.template;
    const model = t.model ?? t.device;
    let id = model ?? file;
    if (out.devices.some((d) => d.device.id.toLowerCase() === id.toLowerCase())) {
      notes.push(`${id} is also another symbol's model, so the device takes the file's name`);
      id = file;
    }
    if (out.devices.some((d) => d.device.id.toLowerCase() === id.toLowerCase())) {
      out.skipped.push({ file, why: `a device ${id} was imported already` });
      continue;
    }
    // The netlist's terminals: the pin list where @pinlist stands, and net attributes (`@body` with body=sub!).
    const format = sym.format ?? "@name @pinlist @model";
    const manual = /tcleval\s*\(/i.test(format);
    const tokens = format.replace(/^\s*tcleval\s*\(([\s\S]*)\)\s*$/i, "$1").split(/\s+/).filter(Boolean);
    const isNet = (attr: string) => attr in t && (/!$/.test(t[attr]) || /^(body|sub|bulk|substrate)$/i.test(attr)) && !/^-?[\d.]/.test(t[attr]);
    const terms: { name: string; from: string; body?: boolean }[] = [];
    for (const tok of tokens) {
      if (/^@pinlist$/i.test(tok)) for (const p of sym.pins) terms.push({ name: p.name, from: p.name });
      else {
        const m = /^@([A-Za-z_]\w*)$/.exec(tok);
        if (m && isNet(m[1])) terms.push({ name: m[1], from: m[1], body: true });
        const pinRef = /^@@(\S+)$/.exec(tok);
        if (pinRef) terms.push({ name: pinRef[1], from: pinRef[1] });
      }
    }
    if (!tokens.some((x) => /^@pinlist$/i.test(x)) && !tokens.some((x) => x.startsWith("@@"))) for (const p of sym.pins) terms.push({ name: p.name, from: p.name });
    if (!terms.length) {
      out.skipped.push({ file, why: "it has no pins" });
      continue;
    }
    const sub = model ? lib.subckts.get(model.toLowerCase()) : undefined;
    const card = model ? lib.models.get(model.toLowerCase()) : undefined;
    if (model && !sub && !card) notes.push(`the model files given define no ${model}`);
    if (sub && sub.ports.length !== terms.length) notes.push(`${model} has ${sub.ports.length} ports and the symbol ${terms.length} terminals, so the pins keep the symbol's names`);
    // Pin names: the subcircuit's ports where they are words, else the symbol's.
    const used = new Set<string>();
    const pins = terms.map((term, i) => {
      const port = sub && sub.ports.length === terms.length ? sub.ports[i] : undefined;
      let name = pinId(port && /[a-z]/i.test(port) ? port : term.name);
      for (let k = 2; used.has(name); k++) name = `${pinId(term.name)}${k}`;
      used.add(name);
      return { ...term, id: name };
    });
    const byName = pins.some((p) => /^(a|anode)$/i.test(p.id)) && pins.some((p) => /^(c|k|cathode)$/i.test(p.id));
    const d = kind === "diode" && !byName ? diodeAnode(sub && sub.ports.length === terms.length ? sub : undefined) : null;
    if (d) {
      // Anode, then cathode, then the rest, as the roles are given in order.
      const order = [d.anode, d.cathode, ...pins.map((_, j) => j).filter((j) => j !== d.anode && j !== d.cathode)];
      const roles = assignRoles(kind, order.map((j) => ({ name: "", body: pins[j].body })));
      if (typeof roles === "string") {
        out.skipped.push({ file, why: roles });
        continue;
      }
      order.forEach((j, k) => ((pins[j] as { role?: PinRole }).role = roles[k]));
    } else {
      const roles = assignRoles(kind, pins.map((p) => ({ name: p.id, body: p.body })));
      if (typeof roles === "string") {
        out.skipped.push({ file, why: roles });
        continue;
      }
      pins.forEach((p, j) => ((p as { role?: PinRole }).role = roles[j]));
    }
    // Parameters: template values the format writes with @.
    const params: Record<string, PdkParam> = {};
    const metres = new Set<string>();
    const writes = new Set([...format.matchAll(/@([A-Za-z_]\w*)/g)].map((m) => m[1]));
    for (const [k, v] of Object.entries(t)) {
      if (NOT_PARAMS.has(k.toLowerCase()) || k.toLowerCase() === "mm_ok" || !writes.has(k) || isNet(k)) continue;
      const pv = paramValue(k, v);
      if (!pv) continue;
      const key = k.toLowerCase();
      if (key in params) {
        notes.push(`the parameter ${k} is given twice (case aside): the first is kept`);
        continue;
      }
      const integer = !pv.metres && Number.isInteger(pv.value) && !LENGTH_KEY.test(key);
      params[key] = { label: LABELS[key] ?? k, unit: pv.metres ? "um" : "", default: pv.value, ...(integer ? { step: 1, integer: true } : {}) };
      if (pv.metres) metres.add(key);
    }
    // The SPICE line from the format.
    const prefix = t.spiceprefix ?? "";
    const pinOf = new Map(pins.map((p) => [p.from.toLowerCase(), p.id]));
    let unread = manual;
    const line = tokens
      .map((tok) => {
        if (/^@spiceprefix@name$/i.test(tok)) return `${prefix}{name}`;
        if (/^@name$/i.test(tok)) return "{name}";
        if (/^@pinlist$/i.test(tok)) return sym.pins.map((p) => `{pin.${pinOf.get(p.name.toLowerCase())}}`).join(" ");
        const pinRef = /^@@(\S+)$/.exec(tok);
        if (pinRef) return `{pin.${pinOf.get(pinRef[1].toLowerCase())}}`;
        const bare = /^@([A-Za-z_]\w*)$/.exec(tok);
        if (bare) {
          const a = bare[1];
          if (isNet(a)) return `{pin.${pinOf.get(a.toLowerCase())}}`;
          if (/^(model|device)$/i.test(a) && model) return model;
          if (a.toLowerCase() in params) return `{${a.toLowerCase()}}${metres.has(a.toLowerCase()) ? "u" : ""}`;
          if (a in t) return t[a];
          unread = true;
          return "";
        }
        const kv = /^([A-Za-z_][\w]*)=@([A-Za-z_]\w*)$/.exec(tok);
        if (kv) {
          const a = kv[2];
          if (a.toLowerCase() in params) return `${kv[1]}={${a.toLowerCase()}}${metres.has(a.toLowerCase()) ? "u" : ""}`;
          if (a in t && !/[{}@]/.test(t[a])) return `${kv[1]}=${t[a]}`;
          notes.push(`the format's ${tok} has no value in the template, so it is left out`);
          return "";
        }
        if (/[@{}]/.test(tok)) {
          unread = true;
          return "";
        }
        return tok;
      })
      .filter(Boolean)
      .join(" ");
    const spice = unread || /[[\]]/.test(line)
      ? [`${prefix}{name}`, ...pins.map((p) => `{pin.${p.id}}`), model ?? id, ...Object.keys(params).map((k) => `${k}={${k}}${metres.has(k) ? "u" : ""}`)].join(" ")
      : line;
    if (spice !== line) notes.push("its format is a Tcl expression or names values the template lacks, so its SPICE line is pins, model and parameters: check it by hand");
    const device: PdkDevice = {
      id,
      kind,
      label: id,
      description: `Imported from ${file}.sym.`,
      supply: "core",
      pins: pins.map((p) => ({ name: p.id, role: (p as unknown as { role: PinRole }).role })),
      params,
      spice,
      ratings: {},
    } as PdkDevice;
    // The symbol, its pins named after the device's; a terminal the symbol does not draw (a net attribute) leaves the device on its kind's drawing.
    let symbolText: string | undefined;
    const drawn = readXschemSymbol(text);
    if (pins.some((p) => p.body)) notes.push(`its symbol draws no pin for ${pins.filter((p) => p.body).map((p) => p.id).join(", ")} (an xschem net attribute), so the device is drawn from its kind`);
    else if (drawn.problems.length) notes.push(`its symbol is not used: ${drawn.problems.join("; ")}`);
    else {
      const rename = new Map(pins.map((p) => [p.from.toLowerCase(), p.id]));
      // The name as xschem writes it, bare (`name=c0`) or quoted (`name="c0"`); the quotes are kept.
      symbolText = text.replace(/^(B\s+5\s[^{\n]*\{[^}]*?\bname=)(?:"([^"]*)"|([^\s}"]+))/gm, (all, head: string, quoted: string | undefined, bare: string | undefined) => {
        const name = quoted ?? bare ?? "";
        const to = rename.get(name.toLowerCase());
        if (!to || to === name.toLowerCase()) return all;
        return quoted !== undefined ? `${head}"${to}"` : `${head}${to}`;
      });
    }
    const netAttrs = Object.fromEntries(pins.filter((p) => p.body).map((p) => [p.from, p.id]));
    out.devices.push({ device, file, netAttrs, ...(symbolText ? { symbolText } : {}), ...(sub || card ? { modelFile: (sub ?? card)!.file } : {}), notes });
  }
  return out;
}

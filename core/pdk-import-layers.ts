// Reads a foundry's KLayout layer files for `pdk import` (core/pdk-import.ts): the layer
// properties (.lyp: names, GDS layer and datatype, colours), the technology (.lyt: grid,
// database unit, which conductors a cut joins) and the LEF/DEF layer map (.map: the pin and
// label datatypes). Then maps the foundry's layers onto the layout engine's (MET1 is the first
// wiring layer above the contact, whatever the foundry calls it). Pure: no file is read here.

import { LAYER, type LayerName } from "./layout-types.ts";
import type { PdkMaskLayer } from "./pdk.ts";

/** One entry of a layer-properties file: a foundry layer and purpose on a GDS layer and datatype. */
export interface LypLayer {
  /** The foundry's layer ("Metal1", "met1", "COMP"). */
  name: string;
  /** Its purpose, lower case ("drawing", "pin", "label", "text", "dummy"); "drawing" when the file gives none. */
  purpose: string;
  gds: [number, number];
  /** The fill colour (#rrggbb), else the frame colour, when the file gives one. */
  color?: string;
}

/** The largest GDS layer or datatype number (GDSII keeps them in two bytes). */
const GDS_MAX = 65535;

/** Purposes a layer's name may end with after "_" (GF180MCU's "Metal1_Label"). */
const SUFFIX_PURPOSES = new Set(["drawing", "label", "pin", "text", "dummy", "slot", "fill", "blk", "block", "net", "boundary", "res", "cut", "obs"]);

const decode = (s: string): string =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Math.min(Number(n), 0x10ffff)))
    .replace(/&amp;/g, "&")
    .trim();

/** The text of `<tag>…</tag>` in an XML fragment (case-blind tag), decoded; undefined when absent. */
function tag(xml: string, name: string): string | undefined {
  const m = new RegExp(`<${name}\\s*>([\\s\\S]*?)</${name}\\s*>`, "i").exec(xml);
  return m ? decode(m[1]) : undefined;
}

/** Every `<tag>…</tag>` of a fragment, in order. */
function tags(xml: string, name: string): string[] {
  return [...xml.matchAll(new RegExp(`<${name}\\s*>([\\s\\S]*?)</${name}\\s*>`, "gi"))].map((m) => decode(m[1]));
}

const withoutComments = (xml: string) => xml.replace(/\r/g, "").replace(/<!--[\s\S]*?-->/g, "");

/** "Metal1.drawing - 68/20", "Metal1_Label", "met1" as layer and purpose. */
function splitName(raw: string): { name: string; purpose: string } {
  const name = raw
    .replace(/\s*-\s*\d+\s*\/\s*\d+\s*$/, "")
    .replace(/\s*\(\s*\d+\s*\/\s*\d+\s*\)\s*$/, "")
    .replace(/\s+\d+\s*\/\s*\d+\s*$/, "")
    .trim();
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) return { name: name.slice(0, dot), purpose: name.slice(dot + 1).toLowerCase() };
  const under = /^(.+)_([A-Za-z]+)$/.exec(name);
  if (under && SUFFIX_PURPOSES.has(under[2].toLowerCase())) return { name: under[1], purpose: under[2].toLowerCase() };
  return { name, purpose: "drawing" };
}

/**
 * A KLayout layer-properties file's layers: every entry with a GDS source, group members
 * included. Entries without one (a group's own row, a wildcard) are left out; a layer and datatype
 * given twice keep the first entry, and each such case is a problem.
 */
export function parseLyp(text: string): { layers: LypLayer[]; problems: string[] } {
  const problems: string[] = [];
  const layers: LypLayer[] = [];
  const seen = new Map<string, string>();
  let xml = withoutComments(text);
  if (!/<layer-properties[\s>]/i.test(xml)) problems.push("it is not a KLayout layer-properties file (no <layer-properties>)");
  // Innermost <properties> blocks first, so a group's members are read and the group's own row after them.
  const inner = /<properties\s*>((?:(?!<properties\s*>)[\s\S])*?)<\/properties\s*>/i;
  for (let guard = 0; guard < 100_000; guard++) {
    const m = inner.exec(xml);
    if (!m) break;
    xml = xml.slice(0, m.index) + xml.slice(m.index + m[0].length);
    const body = m[1].replace(/<group-members\s*>[\s\S]*?<\/group-members\s*>/gi, "");
    const source = tag(body, "source") ?? "";
    const nums = [...source.matchAll(/(\d+)\s*\/\s*(\d+)/g)].pop();
    const rawName = tag(body, "name") ?? "";
    if (!nums) {
      if (source && !/^\*/.test(source) && rawName) problems.push(`${rawName}: its source "${source}" has no GDS layer/datatype, so it is left out`);
      continue;
    }
    const gds: [number, number] = [Number(nums[1]), Number(nums[2])];
    const shown = rawName || source.slice(0, nums.index).replace(/@\d+\s*$/, "").trim() || `${gds[0]}/${gds[1]}`;
    if (gds.some((n) => !Number.isSafeInteger(n) || n > GDS_MAX)) {
      problems.push(`${shown}: GDS ${gds[0]}/${gds[1]} is past ${GDS_MAX}, so it is left out`);
      continue;
    }
    const { name, purpose } = splitName(rawName || source.slice(0, nums.index).replace(/@\d+\s*$/, "").trim() || `L${gds[0]}D${gds[1]}`);
    const key = `${gds[0]}/${gds[1]}`;
    if (seen.has(key)) {
      problems.push(`${name}.${purpose} is on ${key}, as ${seen.get(key)} is: the first one is kept`);
      continue;
    }
    seen.set(key, `${name}.${purpose}`);
    const color = [tag(body, "fill-color"), tag(body, "frame-color")].find((c) => c && /^#[0-9a-f]{6}$/i.test(c));
    layers.push({ name, purpose, gds, ...(color ? { color: color.toLowerCase() } : {}) });
  }
  return { layers, problems };
}

/** What a KLayout technology file says that a package uses. */
export interface LytInfo {
  name?: string;
  description?: string;
  /** Database unit, nm. */
  dbuNm?: number;
  /** The default editing grid (the one marked "!"), nm. */
  gridNm?: number;
  /** The layer-properties file it names. */
  lyp?: string;
  /** The LEF/DEF layer map it names. */
  map?: string;
  /** Connectivity: each connection's layers, in order (a conductor, a cut, a conductor). */
  connections: string[][];
  /** Connectivity symbols: name → expression ("Metal1" → "8/0-8/29"). */
  symbols: Record<string, string>;
  problems: string[];
}

const nm = (um: number) => Math.round(um * 1e6) / 1e3;

/** A KLayout technology file (.lyt). */
export function parseLyt(text: string): LytInfo {
  const xml = withoutComments(text);
  const problems: string[] = [];
  if (!/<technology[\s>]/i.test(xml)) problems.push("it is not a KLayout technology file (no <technology>)");
  // The technology's own fields come before its reader and writer options, which repeat <dbu>.
  const head = xml.split(/<reader-options\s*>/i)[0];
  const out: LytInfo = { connections: [], symbols: {}, problems };
  const name = tag(head, "name");
  if (name) out.name = name;
  const description = tag(head, "description");
  if (description) out.description = description;
  const dbu = Number(tag(head, "dbu"));
  if (Number.isFinite(dbu) && dbu > 0 && dbu < 1) out.dbuNm = nm(dbu);
  else if (tag(head, "dbu") !== undefined) problems.push(`its database unit "${tag(head, "dbu")}" is not a length in µm below 1`);
  const grids = (tag(head, "default-grids") ?? "").split(",").map((g) => g.trim()).filter(Boolean);
  const marked = grids.find((g) => g.endsWith("!"));
  if (marked) {
    const g = Number(marked.slice(0, -1));
    if (Number.isFinite(g) && g > 0 && g < 1000) out.gridNm = nm(g);
    else problems.push(`its default grid "${marked}" is not a length in µm`);
  }
  const lyp = tag(head, "layer-properties_file");
  if (lyp) out.lyp = lyp;
  const map = tag(xml, "map-file");
  if (map) out.map = map;
  const conn = tag(xml, "connectivity") ?? "";
  for (const c of tags(conn, "connection")) {
    const parts = c.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length === 3) out.connections.push(parts);
    else if (parts.length !== 2) problems.push(`the connection "${c}" is not two conductors with a cut between them`);
  }
  for (const s of tags(conn, "symbols")) {
    const m = /^\s*([^=\s]+)\s*=\s*'?([^']*)'?\s*$/.exec(s);
    if (!m) {
      problems.push(`the symbol "${s}" is not name='expression'`);
      continue;
    }
    if (m[1] in out.symbols && out.symbols[m[1]] !== m[2]) problems.push(`the symbol ${m[1]} is defined twice: the last one is used, as KLayout does`);
    out.symbols[m[1]] = m[2];
  }
  return out;
}

/** One line of a LEF/DEF layer map: a layer's use (NET, PIN, FILL, …) on a GDS layer and datatype. */
export interface MapEntry {
  name: string;
  uses: string[];
  gds: [number, number];
}

/** A LEF/DEF layer map (.map): its lines, and the label layer per layer (`NAME Metal1/PIN 8 25`). */
export function parseLayerMap(text: string): { entries: MapEntry[]; labels: Record<string, [number, number]>; problems: string[] } {
  const entries: MapEntry[] = [];
  const labels: Record<string, [number, number]> = {};
  const problems: string[] = [];
  text.replace(/\r/g, "").split("\n").forEach((raw, i) => {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) return;
    const w = line.split(/\s+/);
    if (w.length < 4 || !/^\d+$/.test(w[w.length - 2]) || !/^\d+$/.test(w[w.length - 1])) {
      problems.push(`line ${i + 1} ("${line.slice(0, 60)}") is not "name uses layer datatype"`);
      return;
    }
    const gds: [number, number] = [Number(w[w.length - 2]), Number(w[w.length - 1])];
    if (gds.some((n) => n > GDS_MAX)) {
      problems.push(`line ${i + 1}: GDS ${gds[0]}/${gds[1]} is past ${GDS_MAX}`);
      return;
    }
    if (w[0].toUpperCase() === "NAME") {
      const of = /^([^/]+)\//.exec(w[1])?.[1];
      if (of && !(of.toLowerCase() in labels)) labels[of.toLowerCase()] = gds;
      return;
    }
    entries.push({ name: w[0], uses: w.slice(1, -2).join(",").toUpperCase().split(",").filter(Boolean), gds });
  });
  return { entries, labels, problems };
}

// ---------- mapping onto the layout engine's layers ----------

/** How the import mapped one layout layer. */
export interface LayerChoice {
  layer: LayerName;
  mask: PdkMaskLayer;
  /** How it was found: the technology's connectivity, or the layer's name. */
  how: "connectivity" | "name";
}

export interface LayerMapping {
  layers: Partial<Record<LayerName, PdkMaskLayer>>;
  /** The tie diffusion's own mask, when the process draws ties on a layer of their own. */
  tap?: PdkMaskLayer;
  choices: LayerChoice[];
  /** The foundry's drawn layers no layout layer maps (device markers, implants, fill): for `layout.devices.<id>.layers`. */
  unmapped: LypLayer[];
  /** Colours of the mapped layers, by layout layer (the format has no place for them yet). */
  colors: Partial<Record<LayerName, string>>;
  problems: string[];
}

/** The engine's metals and cuts bottom up, in the order a stack fills them. */
const METALS: LayerName[] = ["MET1", "MET2", "MET3", "MET4", "MET5", "TOPMETAL1", "TOPMETAL2"];
const CUTS: LayerName[] = ["CONT", "VIA1", "VIA2", "VIA3", "VIA4", "TOPVIA1", "TOPVIA2"];
/** Layers that carry pins: the routing layers. */
const PINNED = new Set<LayerName>(["POLY", ...METALS]);

const NAMED: [LayerName | "tap", RegExp][] = [
  ["NWELL", /^n_?well$/i],
  ["PIMP", /^(psd|psdm|pplus|p_plus|pimp|pimplant)$/i],
  ["NIMP", /^(nsd|nsdm|nplus|n_plus|nimp|nimplant)$/i],
  ["MIM", /^(mim|capm|cmim|mimcap|mim_cap)$/i],
  ["IND", /^ind$/i],
  ["BOUNDARY", /^(prboundary|pr_?bndry|prbndry|outline)$/i],
  ["tap", /^tap$/i],
];
const POLY_NAME = /^(gat)?poly\d*$/i;
const DIFF_NAME = /^(activ|active|diff|comp|od|oxide)$/i;
const CONTACT_NAME = /^(cont|contact|co|licon\d*)$/i;
const TAP_NAME = /tap/i;

/** A metal's place in a stack read from names: li* below metal 1, top metals above every plain metal. */
function metalRank(name: string): number | null {
  if (/^li\d*$/i.test(name)) return 0;
  const plain = /^(?:metal|met|m)(\d+)$/i.exec(name);
  if (plain) return Number(plain[1]);
  const top = /^(?:top_?metal|metaltop|tm)(\d*)$/i.exec(name);
  if (top) return 100 + (top[1] ? Number(top[1]) : 1);
  return null;
}

/** A cut's place read from its name: the rank of the metal below it, or −1 for the contact. */
function cutRank(name: string): number | null {
  if (CONTACT_NAME.test(name)) return -1;
  if (/^mcon$/i.test(name)) return 0;
  const via = /^(?:via|v)(\d*)$/i.exec(name);
  if (via) return via[1] ? Number(via[1]) : 1;
  const top = /^(?:top_?via|tv)(\d*)$/i.exec(name);
  if (top) return 100 + (top[1] ? Number(top[1]) : 1) - 1;
  return null;
}

/**
 * Maps the foundry's layers onto the layout engine's: the conductor stack from the technology's
 * connectivity (poly and diffusion through the contact to the first metal, then each cut to the
 * next metal), else from the layers' names; wells, implants, the MIM plate, the inductor marker,
 * the cell boundary and the tie layer from their names. The routing layers take their pin and
 * label purposes, the label from the layer map's `NAME` line when it gives one.
 */
export function mapLayers(lyp: LypLayer[], lyt?: LytInfo, map?: { labels: Record<string, [number, number]> }): LayerMapping {
  const problems: string[] = [];
  const bases = new Map<string, LypLayer[]>();
  for (const l of lyp) {
    const k = l.name.toLowerCase();
    bases.set(k, [...(bases.get(k) ?? []), l]);
  }
  const drawnOf = (base: string, prefer = "drawing"): LypLayer | undefined => {
    const all = bases.get(base.toLowerCase()) ?? [];
    return all.find((l) => l.purpose === prefer) ?? all.find((l) => l.purpose === "drawing") ?? (all.length === 1 ? all[0] : undefined);
  };
  const byGds = (l: number, d: number) => lyp.find((x) => x.gds[0] === l && x.gds[1] === d);

  /** A connectivity name: a GDS pair, a symbol (its first operand), a layer's name, or the one layer it starts. */
  const resolve = (ref: string, depth = 0): LypLayer | undefined => {
    const r = ref.trim().replace(/^'|'$/g, "");
    const pair = /^(\d+)\s*\/\s*(\d+)$/.exec(r);
    if (pair) return byGds(Number(pair[1]), Number(pair[2])) ?? { name: `${pair[1]}/${pair[2]}`, purpose: "drawing", gds: [Number(pair[1]), Number(pair[2])] };
    if (lyt && r in lyt.symbols && depth < 8) {
      const first = lyt.symbols[r].split(/[-+*&^|]/)[0].trim();
      if (first && first !== r) return resolve(first, depth + 1);
    }
    const named = drawnOf(r);
    if (named) return named;
    // "li" for "li1": the name with a number after it, else the one layer whose name starts so.
    const lower = r.toLowerCase();
    const numbered = [...bases.keys()].filter((k) => new RegExp(`^${lower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\d+$`).test(k));
    if (numbered.length === 1) return drawnOf(numbered[0]);
    const starts = [...bases.keys()].filter((k) => k.startsWith(lower));
    return starts.length === 1 ? drawnOf(starts[0]) : undefined;
  };

  const choices: LayerChoice[] = [];
  const used = new Set<string>();
  const take = (layer: LayerName | "tap", l: LypLayer | undefined, how: LayerChoice["how"]) => {
    if (!l) return;
    const key = `${l.gds[0]}/${l.gds[1]}`;
    if (layer === "tap") {
      tap = { name: l.name, gds: l.gds };
      used.add(key);
      return;
    }
    if (choices.some((c) => c.layer === layer)) return;
    const mask: PdkMaskLayer = { name: l.name, gds: l.gds };
    if (PINNED.has(layer)) {
      const all = bases.get(l.name.toLowerCase()) ?? [];
      const pin = all.find((x) => x.purpose === "pin");
      const label = map?.labels[l.name.toLowerCase()] ?? all.find((x) => x.purpose === "text")?.gds ?? all.find((x) => x.purpose === "label")?.gds;
      if (pin) mask.pin = pin.gds;
      if (label) mask.label = label;
    }
    choices.push({ layer, mask, how });
    used.add(key);
  };
  let tap: PdkMaskLayer | undefined;

  // The conductor stack: from the technology's connectivity when it has one.
  const links = (lyt?.connections ?? [])
    .map(([a, c, b]) => ({ lower: resolve(a), cut: resolve(c), upper: resolve(b), text: `${a},${c},${b}` }))
    .filter((k) => {
      if (k.lower && k.cut && k.upper) return true;
      problems.push(`the connection ${k.text} names a layer the layer file does not have, so it is left out`);
      return false;
    }) as { lower: LypLayer; cut: LypLayer; upper: LypLayer; text: string }[];
  const same = (a: LypLayer, b: LypLayer) => a.gds[0] === b.gds[0] && a.gds[1] === b.gds[1];
  if (links.length) {
    const uppers = links.map((k) => k.upper);
    const bottom = links.filter((k) => !uppers.some((u) => same(u, k.lower)));
    // The stack starts at poly (or, without poly, the contact) through the contact to the first metal.
    const polyLink = bottom.find((k) => POLY_NAME.test(k.lower.name)) ?? bottom.find((k) => CONTACT_NAME.test(k.cut.name));
    if (!polyLink) problems.push("the connectivity has no poly or contact at its bottom, so the stack is read from the layers' names");
    else {
      take(POLY_NAME.test(polyLink.lower.name) ? "POLY" : "DIFF", polyLink.lower, "connectivity");
      const throughContact = bottom.filter((k) => k !== polyLink && same(k.cut, polyLink.cut));
      const diffLink = throughContact.find((k) => DIFF_NAME.test(k.lower.name)) ?? throughContact.find((k) => !TAP_NAME.test(k.lower.name));
      if (diffLink) take("DIFF", diffLink.lower, "connectivity");
      take("CONT", polyLink.cut, "connectivity");
      let metal: LypLayer | undefined = polyLink.upper;
      const visited: LypLayer[] = [];
      const seen = (l: LypLayer) => visited.some((v) => same(v, l)) || same(l, polyLink.lower);
      for (let i = 0; metal && i < METALS.length; i++) {
        take(METALS[i], metal, "connectivity");
        visited.push(metal);
        const ups = links.filter((k) => same(k.lower, metal!) && !seen(k.upper));
        const goesOn = (k: (typeof links)[number]) => links.some((n) => same(n.lower, k.upper) && !same(n.upper, k.lower) && !seen(n.upper));
        const up = ups.find((k) => metalRank(k.upper.name) !== null && goesOn(k)) ?? ups.find(goesOn) ?? ups.find((k) => metalRank(k.upper.name) !== null) ?? ups[0];
        if (!up) break;
        if (i + 1 < CUTS.length) take(CUTS[i + 1], up.cut, "connectivity");
        metal = up.upper;
        if (i + 1 >= METALS.length) problems.push(`the stack has more metals than the layout's ${METALS.length}: ${metal.name} and above are left out`);
      }
    }
  }
  // Else from the names: metals ranked li*, metal1.., top metals; each cut between the metals it joins.
  if (!choices.some((c) => c.layer === "MET1")) {
    const drawn = [...bases.keys()].map((k) => drawnOf(k)).filter((l): l is LypLayer => !!l);
    const metals = drawn.filter((l) => metalRank(l.name) !== null).sort((a, b) => metalRank(a.name)! - metalRank(b.name)!);
    metals.slice(0, METALS.length).forEach((m, i) => take(METALS[i], m, "name"));
    if (metals.length > METALS.length) problems.push(`the layer file has more metals than the layout's ${METALS.length}: ${metals.slice(METALS.length).map((m) => m.name).join(", ")} are left out`);
    const ranks = metals.map((m) => metalRank(m.name)!);
    for (const c of drawn) {
      const r = cutRank(c.name);
      if (r === null) continue;
      if (r === -1) take("CONT", c, "name");
      else {
        // The cut joins the metal of its rank (the highest plain metal for the first top via) and the next.
        const below = r >= 100 ? Math.max(...ranks.filter((x) => x < 100 || x <= r)) : r;
        const i = ranks.indexOf(below);
        if (i >= 0 && i + 1 < CUTS.length && i + 1 < metals.length) take(CUTS[i + 1], c, "name");
      }
    }
  }
  if (!choices.some((c) => c.layer === "POLY")) take("POLY", [...bases.keys()].filter((k) => POLY_NAME.test(k)).map((k) => drawnOf(k)).find(Boolean), "name");
  if (!choices.some((c) => c.layer === "DIFF")) take("DIFF", [...bases.keys()].filter((k) => DIFF_NAME.test(k)).map((k) => drawnOf(k)).find(Boolean), "name");
  for (const [layer, re] of NAMED) {
    const base = [...bases.keys()].find((k) => re.test(k));
    if (base) take(layer, drawnOf(base, layer === "BOUNDARY" ? "boundary" : "drawing"), "name");
  }

  const order = Object.keys(LAYER) as LayerName[];
  choices.sort((a, b) => order.indexOf(a.layer) - order.indexOf(b.layer));
  const layers: Partial<Record<LayerName, PdkMaskLayer>> = {};
  const colors: Partial<Record<LayerName, string>> = {};
  for (const c of choices) {
    layers[c.layer] = c.mask;
    const color = lyp.find((l) => same(l, { name: "", purpose: "", gds: c.mask.gds }))?.color;
    if (color) colors[c.layer] = color;
  }
  const unmapped = lyp.filter((l) => l.purpose === "drawing" && !used.has(`${l.gds[0]}/${l.gds[1]}`));
  return { layers, ...(tap ? { tap } : {}), choices, unmapped, colors, problems };
}

// `pdk import`: starts a PDK package (pdk.json and symbols/) from a foundry's own files: the
// KLayout layer properties (.lyp), technology (.lyt) and layer map (.map) for the mask layers,
// the xschem symbol library for the devices, and the SPICE model files for the devices' pins,
// the corners and the model sets. Pure: core/pdk-import-node.ts reads and writes the files.
// What the files cannot say (design rules, decks, how each device is drawn, ratings, the
// manifest) is left out, listed in the report with what to do, and `pdk check` names it again.

import type { PdkDevice } from "./pdk.ts";
import { CORNER_LABELS, compiledModelTypes, cornerLibraries, importDevices, parseSpiceLibrary, readXschemDeviceSymbol, type CornerLibrary, type ImportedDevice } from "./pdk-import-devices.ts";
import { mapLayers, parseLayerMap, parseLyp, parseLyt, type LayerMapping, type LytInfo } from "./pdk-import-layers.ts";

export interface PdkImportFile {
  /** The file's path as given (for the report). */
  file: string;
  text: string;
}

export interface PdkImportInput {
  /** The package id (lower case). */
  id: string;
  name?: string;
  /** Core supply in volts: the supply, and every transistor's ratings, until the author sets them. */
  supply?: number;
  lyp?: PdkImportFile;
  lyt?: PdkImportFile;
  map?: PdkImportFile;
  /** xschem symbols by file name without `.sym`. */
  symbols?: Record<string, string>;
  /** The symbol library's folder name (`sg13g2_pr`), for the xschem export's symbol paths. */
  symbolLibrary?: string;
  /** Model files by path relative to the models folder. */
  models?: Record<string, string>;
}

export interface PdkImportReport {
  id: string;
  /** What the package got from the files. */
  filled: string[];
  /** What the author still has to write, each with what to do. */
  left: { what: string; fix: string }[];
  layers: { layer: string; gds: [number, number]; from: string; how: string }[];
  /** Drawn layers of the .lyp that no layout layer takes (markers, fill, text): kept out of the package. */
  unmapped: string[];
  devices: { id: string; kind: string; pins: string[]; from: string; notes: string[] }[];
  skipped: { file: string; why: string }[];
  corners: string[];
  modelSets: string[];
  /** Model types ngspice has not built in: the package needs them as compiled plug-ins. */
  compiledModels: { type: string; files: string[] }[];
  problems: string[];
}

export interface PdkImportResult {
  /** The package (pdk.json's content; it may not pass `pdk check` until the author fills in what is left). */
  pdk: Record<string, unknown>;
  /** symbols/<name>.sym files to write. */
  symbols: Record<string, string>;
  report: PdkImportReport;
}

const round = (v: number) => Number(v.toPrecision(6));

/** A corner library's sections as `.lib` lines per corner of the package, the missing ones on its typical section. */
function libLines(lib: CornerLibrary, corners: string[]): Record<string, string[]> {
  const fallback = lib.corners.tt ?? Object.values(lib.corners)[0];
  return Object.fromEntries(corners.map((c) => [c, [`.lib "{models}/${lib.file}" ${lib.corners[c] ?? fallback}`]]));
}

/** A set id from a corner library's file: cornerMOShv.lib → moshv, cornerRES.lib → res. */
function setId(file: string, taken: Set<string>): string {
  const stem = file.split("/").pop()!.replace(/\.[^.]*$/, "");
  let id = stem.replace(/^corners?_?/i, "").replace(/_?corners?$/i, "").toLowerCase().replace(/[^a-z0-9_]/g, "_") || stem.toLowerCase();
  for (let k = 2; taken.has(id); k++) id = `${id.replace(/_\d+$/, "")}_${k}`;
  taken.add(id);
  return id;
}

export function importPdk(input: PdkImportInput): PdkImportResult {
  const problems: string[] = [];
  const filled: string[] = [];
  const left: PdkImportReport["left"] = [];
  const at = (f: PdkImportFile | undefined, list: string[]) => list.map((p) => `${f?.file}: ${p}`);

  // ---- Layers ----
  const lyp = input.lyp ? parseLyp(input.lyp.text) : null;
  const lyt: LytInfo | undefined = input.lyt ? parseLyt(input.lyt.text) : undefined;
  const map = input.map ? parseLayerMap(input.map.text) : undefined;
  if (lyp) problems.push(...at(input.lyp, lyp.problems));
  if (lyt) problems.push(...at(input.lyt, lyt.problems));
  if (map) problems.push(...at(input.map, map.problems));
  let layers: LayerMapping | null = null;
  if (lyp) {
    layers = mapLayers(lyp.layers, lyt, map);
    problems.push(...layers.problems);
    if (Object.keys(layers.layers).length) filled.push(`${Object.keys(layers.layers).length} layout layers with their GDS layer, datatype, pin and label`);
  }

  // ---- Models and devices ----
  const lib = parseSpiceLibrary(input.models ?? {});
  problems.push(...lib.problems);
  const imported = importDevices(input.symbols ?? {}, lib);
  const devices: ImportedDevice[] = imported.devices;
  const corners = cornerLibraries(lib);
  const mos = (kind: string) => devices.filter((d) => d.device.kind === kind).sort((a, b) => (Number(a.device.params.l?.default) || Infinity) - (Number(b.device.params.l?.default) || Infinity));
  const defaultNmos = mos("nmos")[0];
  const defaultPmos = mos("pmos")[0];
  const base = defaultNmos?.modelFile ? corners.find((c) => c.reads.has(defaultNmos.modelFile!)) : undefined;
  const cornerIds = base ? Object.keys(base.corners).sort((a, b) => Object.keys(CORNER_LABELS).indexOf(a) - Object.keys(CORNER_LABELS).indexOf(b)) : ["tt"];
  const modelSets: Record<string, { corners: Record<string, string[]> }> = {};
  const setOf = new Map<string, string>();
  const taken = new Set<string>();
  for (const c of corners) {
    if (c === base) continue;
    const id = setId(c.file, taken);
    modelSets[id] = { corners: libLines(c, cornerIds) };
    for (const f of c.reads) if (!setOf.has(f)) setOf.set(f, id);
  }
  let simCorners: Record<string, { label: string; lines: string[] }>;
  if (base) {
    simCorners = Object.fromEntries(cornerIds.map((c) => [c, { label: CORNER_LABELS[c], lines: libLines(base, cornerIds)[c] }]));
    filled.push(`${cornerIds.length} corners from ${base.file}`);
  } else {
    simCorners = { tt: { label: "Typical", lines: [] } };
    left.push({ what: "Process corners", fix: input.models ? "No corner library (.lib with tt, ff, ss sections) reads the default NMOS's model: write simulator.ngspice.corners by hand." : "Give --models, or write simulator.ngspice.corners by hand." });
  }
  for (const d of devices) {
    const f = d.modelFile;
    if (!f || (base && base.reads.has(f))) continue;
    let set = setOf.get(f);
    if (!set) {
      set = setId(f, taken);
      setOf.set(f, set);
      modelSets[set] = { corners: Object.fromEntries(cornerIds.map((c) => [c, [`.include "{models}/${f}"`]])) };
    }
    (d.device as PdkDevice & { models?: string[] }).models = [set];
  }
  const used = new Set(devices.flatMap((d) => (d.device as { models?: string[] }).models ?? []));
  for (const k of Object.keys(modelSets)) if (!used.has(k)) delete modelSets[k];
  if (Object.keys(modelSets).length) filled.push(`${Object.keys(modelSets).length} model sets (${Object.keys(modelSets).join(", ")})`);
  const compiled = compiledModelTypes(lib);
  if (compiled.length) left.push({ what: `Compiled models (${compiled.map((c) => c.type).join(", ")})`, fix: "ngspice needs them as OSDI plug-ins: add simulator.ngspice.plugins and the init lines that load them." });

  // ---- Supplies and ratings ----
  const supply = input.supply !== undefined && Number.isFinite(input.supply) && input.supply > 0 && input.supply < 1000 ? input.supply : undefined;
  const supplies = supply ? { core: { label: `${supply} V core`, nominal: supply, max: round(supply * 1.1) } } : {};
  if (supply) filled.push(`a ${supply} V core supply (max ${round(supply * 1.1)} V)`);
  else left.push({ what: "Supplies", fix: "Give --supply with the core voltage, or write supplies by hand." });
  for (const d of devices) {
    const k = d.device.kind;
    if ((k === "nmos" || k === "pmos") && supply) d.device.ratings = { vgsMax: round(supply * 1.1), vdsMax: round(supply * 1.1) };
  }
  if (devices.some((d) => d.device.kind === "nmos" || d.device.kind === "pmos")) left.push({ what: "Transistor ratings", fix: supply ? "Each transistor is rated at the core supply's max: set the thick-oxide ones' vgsMax and vdsMax." : "Set each transistor's ratings.vgsMax and vdsMax." });
  if (devices.length) filled.push(`${devices.length} devices with their pins, parameters and SPICE lines`);

  // ---- Symbols and the xschem export ----
  const symbols: Record<string, string> = {};
  const xschemDevices: Record<string, { symbol: string; attrs: string }> = {};
  for (const d of devices) {
    const file = d.file;
    if (d.symbolText) {
      symbols[file] = d.symbolText;
      d.device.symbol = file;
    }
    if (input.symbolLibrary && input.symbols?.[file]) {
      const t = readXschemDeviceSymbol(file, input.symbols[file]).template;
      const attrs = Object.entries(t)
        // The instance name is the part's; a value worked out from the others (`expr_eng(@w …)`) is xschem's own.
        .filter(([k, v]) => k !== "name" && !(k === "value" && v.includes("@")))
        .map(([k, v]) => {
          const key = k.toLowerCase();
          if (key in d.device.params) {
            const metres = d.device.params[key].unit === "um";
            return `${k}={${key}}${metres ? (/u$/i.test(v.trim()) ? "u" : "e-6") : ""}`;
          }
          if (d.netAttrs[k]) return `${k}={net.${d.netAttrs[k]}}`;
          return /\s/.test(v) ? `${k}="${v}"` : `${k}=${v}`;
        });
      xschemDevices[d.device.id] = { symbol: `${input.symbolLibrary}/${file}.sym`, attrs: attrs.join(" ") };
    }
  }
  if (Object.keys(symbols).length) filled.push(`${Object.keys(symbols).length} symbols`);
  const tt = base?.corners.tt;
  // `{corner}` stands for the corner's id (tt, ff, ss…), so every section must be named prefix + id
  // (`mos_tt`, `mos_ff`); a library whose sections say it otherwise (`mos_typ`) gets no such line.
  const prefix = tt && /tt$/i.test(tt) ? tt.slice(0, -2) : undefined;
  const cornerCode = base && prefix !== undefined && Object.entries(base.corners).every(([c, s]) => s.toLowerCase() === `${prefix}${c}`.toLowerCase()) ? `.lib ${base.file.split("/").pop()} ${prefix}{corner}` : undefined;

  // ---- What only the author can write ----
  left.push(
    { what: "Manifest (foundry, node, licence, upstream, summary)", fix: "Fill in manifest's empty fields." },
    { what: "Design rules", fix: "Write layout.rules (width, spacing, enclosure) from the foundry's manual or DRC deck." },
    { what: "Routing unit", fix: "Set layout.unit in nm (a multiple of the grid)." },
    { what: "How each device is drawn", fix: "Add layout.devices for each device the generator should draw." },
    { what: "Sign-off decks", fix: "Add layout.signoff with the foundry's DRC and LVS decks." },
    { what: "Temperature range", fix: "The range is -40 to 125 °C: correct simulator.ngspice.temperature if the models differ." },
  );

  const name = input.name ?? lyt?.description ?? lyt?.name ?? input.id;
  const layout: Record<string, unknown> | undefined = layers && Object.keys(layers.layers).length
    ? { ...(lyt?.gridNm ? { grid: lyt.gridNm } : {}), layers: layers.layers, ...(layers.tap ? { tap: layers.tap } : {}) }
    : undefined;
  if (layers && !lyt?.gridNm) left.push({ what: "Manufacturing grid", fix: "Set layout.grid in nm (the .lyt gives it as default-grids)." });
  if (!lyp) left.push({ what: "Layers", fix: "Give --lyp (or --lyt beside its .lyp) to map the layout layers." });

  const defaultDevices: Record<string, string> = {};
  if (defaultNmos) defaultDevices.nmos = defaultNmos.device.id;
  if (defaultPmos) defaultDevices.pmos = defaultPmos.device.id;
  const pdk: Record<string, unknown> = {
    format: "latchworks.pdk/0",
    id: input.id,
    version: "0.1.0",
    manifest: { name, foundry: "", node: "", licence: "", upstream: "", summary: "", goodFor: [], tapeout: { possible: false, note: "", shuttles: [] } },
    supplies,
    ...(supply ? { defaultSupply: "core" } : {}),
    defaultDevices,
    devices: devices.map((d) => d.device),
    simulator: {
      ngspice: {
        corners: simCorners,
        defaultCorner: cornerIds.includes("tt") ? "tt" : cornerIds[0],
        temperature: { default: 27, min: -40, max: 125 },
        ...(Object.keys(modelSets).length ? { modelSets } : {}),
      },
    },
    ...(layout ? { layout } : {}),
    ...(Object.keys(xschemDevices).length ? { xschem: { ...(cornerCode ? { cornerCode } : {}), devices: xschemDevices } } : {}),
  };

  const report: PdkImportReport = {
    id: input.id,
    filled,
    left,
    layers: layers
      ? Object.entries(layers.layers).map(([layer, m]) => {
          const choice = layers!.choices.find((c) => c.layer === layer);
          return { layer, gds: m!.gds, from: choice?.mask.name ?? "", how: choice?.how ?? "" };
        })
      : [],
    unmapped: (layers?.unmapped ?? []).filter((l) => l.purpose === "drawing").map((l) => l.name),
    devices: devices.map((d) => ({ id: d.device.id, kind: d.device.kind, pins: d.device.pins.map((p) => `${p.name}:${p.role}`), from: `${d.file}.sym`, notes: d.notes })),
    skipped: imported.skipped,
    corners: Object.keys(simCorners),
    modelSets: Object.keys(modelSets),
    compiledModels: compiled,
    problems,
  };
  return { pdk, symbols, report };
}

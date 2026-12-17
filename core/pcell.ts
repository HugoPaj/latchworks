// Foundry PCells: a device the package draws with the foundry's own generator (a KLayout Python
// PCell library, `layout.devices.<id>.pcell`), placed as a fixed foundry cell (core/foundry-cells.ts).
//
// Pure. The cell's GDS and its record come from an engine the host registers
// (`registerPcellEngine`; core/pcell-node.ts runs Python), or are handed over from a project's
// `pcells/` folder (`providePcell`), so a project opens, checks and signs off without Python.
// Without either, `resolvePcell` says why and the generator draws the device itself.

import type { Pdk, PdkDevice, PdkDevicePcell } from "./pdk.ts";
import { sha256HexText } from "./sha256.ts";
import { forgetFoundryGds, provideFoundryGds } from "./foundry-cells.ts";
import type { Circuit } from "./netlist.ts";
import { deriveRules, isLayer, METAL_STACK, newShapeId, paramsOf, type Box, type LayerName, type LayoutCell, type LayoutFoundry, type LayoutRect } from "./layout-types.ts";

export const PCELL_RECORD_FORMAT = "latchworks.pcell/1";
/** The project folder that keeps each cell a PCell drew (with its record beside it). */
export const PCELL_DIR = "pcells";
/** A cell's file in a project: `pcells/<device>-<key>.gds`, nothing else (no folder, no other name). */
export const PCELL_FILE = /^pcells\/[A-Za-z0-9_]+-[0-9a-f]{12}\.gds$/;
export const PCELL_ADDON = "pcell-runtime";

type Nm4 = [number, number, number, number];

/** What the engine is asked to draw. */
export interface PcellRequest {
  pdkId: string;
  pdkVersion: string;
  device: string;
  /** The key of `layout.pcellLibraries`, the library's own name. */
  library: string;
  libraryVersion: string;
  cell: string;
  /** The PCell's parameters, rendered from the package's templates. */
  params: Record<string, string | number | boolean>;
  key: string;
  /** `pcells/<device>-<key>.gds`. */
  file: string;
  /** The structure name in that file. */
  structure: string;
}

/** What the engine reported for a cell, kept beside its GDS as `pcells/<device>-<key>.json`. */
export interface PcellRecord {
  format: typeof PCELL_RECORD_FORMAT;
  pdk: { id: string; version: string };
  device: string;
  engine: "klayout-python";
  library: string;
  libraryVersion: string;
  cell: string;
  params: Record<string, string | number | boolean>;
  key: string;
  file: string;
  structure: string;
  /** SHA-256 of the GDS file. */
  sha256: string;
  python: string;
  klayout: string;
  bbox: Nm4;
  layers: { gds: [number, number]; bbox: Nm4 }[];
  pins: { name: string; term: string; gds: [number, number]; box: Nm4 }[];
  texts?: { text: string; gds: [number, number]; at: [number, number] }[];
}

/** An engine: draws the requested cell, or says why it cannot (no runtime, the PCell failed). */
export type PcellEngine = (pdk: Pdk, req: PcellRequest) => { record: PcellRecord; bytes: Uint8Array } | { error: string; missingRuntime?: boolean };

const engines = new Map<string, PcellEngine>();
const records = new Map<string, PcellRecord>();
const failures = new Map<string, { error: string; missingRuntime?: boolean; fix?: string }>();
const rkey = (pdkId: string, file: string) => `${pdkId}\n${file}`;

/** Lets the generator ask a host's engine (Python) for cells of this package. */
export function registerPcellEngine(pdkId: string, engine: PcellEngine | null): void {
  if (engine) engines.set(pdkId, engine);
  else engines.delete(pdkId);
  for (const k of [...failures.keys()]) if (k.startsWith(`${pdkId}\n`)) failures.delete(k);
}

/** Hands a drawn cell (from a project's `pcells/` folder or the engine's cache) to the generator and the exporter. */
export function providePcell(pdkId: string, record: PcellRecord, bytes: Uint8Array): void {
  records.set(rkey(pdkId, record.file), record);
  provideFoundryGds(pdkId, record.file, bytes);
}

/** The record of a cell handed over or drawn in this process. */
export function pcellRecordOf(pdkId: string, file: string): PcellRecord | null {
  return records.get(rkey(pdkId, file)) ?? null;
}

/**
 * Records why a cell cannot be drawn here, so the generator draws the device itself and says why:
 * for a host whose engine runs elsewhere (the app asks its backend before it generates).
 */
export function notePcellFailure(pdkId: string, file: string, why: { error: string; missingRuntime?: boolean; fix?: string }): void {
  failures.set(rkey(pdkId, file), why);
}

/** Forgets why this package's cells could not be drawn, so the next generation asks again. */
export function forgetPcellFailures(pdkId: string): void {
  for (const k of [...failures.keys()]) if (k.startsWith(`${pdkId}\n`)) failures.delete(k);
}

/** Why a cell could not be drawn here, when it could not. */
export function pcellFailureOf(pdkId: string, file: string): { error: string; missingRuntime?: boolean; fix?: string } | null {
  return failures.get(rkey(pdkId, file)) ?? null;
}

/**
 * The cells a circuit's layout would place by PCell (its own instances and its subcircuits'), one
 * request per cell, with the parameters the generator draws each device at. For a host that
 * fetches them before generating (the app, from its backend).
 */
export function pcellRequestsOf(pdk: Pdk, circuit: Pick<Circuit, "instances" | "subcircuits">): { device: string; params: Record<string, number>; request: PcellRequest }[] {
  const out = new Map<string, { device: string; params: Record<string, number>; request: PcellRequest }>();
  for (const inst of [...circuit.instances, ...(circuit.subcircuits ?? []).flatMap((sc) => sc.instances)]) {
    const device = (inst as { device?: unknown }).device;
    if (typeof device !== "string" || pdk.layout?.devices?.[device]?.cell) continue;
    const dev = pdk.devices.find((d) => d.id === device);
    if (!dev || !devicePcell(pdk, dev.id)) continue;
    const params = paramsOf(dev, inst as Parameters<typeof paramsOf>[1]);
    try {
      const request = pcellRequest(pdk, dev.id, params);
      if (request && !out.has(request.file)) out.set(request.file, { device: dev.id, params, request });
    } catch {
      // A template the device has no value for: the generator says so when it draws the device.
    }
  }
  return [...out.values()];
}

/** Forgets every cell (with its GDS bytes) and failure (tests). */
export function clearPcells(): void {
  for (const [k, r] of records) forgetFoundryGds(k.slice(0, k.indexOf("\n")), r.file);
  records.clear();
  failures.clear();
}

/** The PCell a package names for a device, with its library; null when the device is drawn by Latchworks. */
export function devicePcell(pdk: Pdk, deviceId: string): { pcell: PdkDevicePcell; library: NonNullable<NonNullable<Pdk["layout"]>["pcellLibraries"]>[string] } | null {
  const pcell = pdk.layout?.devices?.[deviceId]?.pcell;
  const library = pcell ? pdk.layout?.pcellLibraries?.[pcell.library] : undefined;
  return pcell && library ? { pcell, library } : null;
}

const fmt = (v: number) => String(Number(v.toPrecision(12)));

/**
 * The PCell's parameters for an instance's device parameters: `{name}` in a template is the
 * instance's value; a template that is exactly `{name}` is the number itself. Throws on a
 * template naming a parameter the device lacks.
 */
export function renderPcellParams(pcell: PdkDevicePcell, params: Record<string, number>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, t] of Object.entries(pcell.params)) {
    if (typeof t !== "string") {
      out[k] = t;
      continue;
    }
    const whole = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(t);
    if (whole) {
      const v = params[whole[1]];
      if (v === undefined || !Number.isFinite(v)) throw new Error(`The PCell parameter ${k} reads {${whole[1]}}, which the device has no value for. Fix layout.devices.<id>.pcell.params in the package.`);
      out[k] = v;
      continue;
    }
    out[k] = t.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
      const v = params[name];
      if (v === undefined || !Number.isFinite(v)) throw new Error(`The PCell parameter ${k} reads {${name}}, which the device has no value for. Fix layout.devices.<id>.pcell.params in the package.`);
      return fmt(v);
    });
  }
  return out;
}

const canonical = (v: unknown): string =>
  v && typeof v === "object" && !Array.isArray(v)
    ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`
    : JSON.stringify(v);

const safeName = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_");

/** The request for one instance's cell: keyed by the package's version, the library's, the cell and its parameters. */
export function pcellRequest(pdk: Pdk, deviceId: string, params: Record<string, number>): PcellRequest | null {
  const found = devicePcell(pdk, deviceId);
  if (!found) return null;
  const { pcell, library } = found;
  const rendered = renderPcellParams(pcell, params);
  const key = sha256HexText(canonical({ pdk: pdk.id, version: pdk.version, engine: pcell.engine, library: pcell.library, libraryVersion: library.version, cell: pcell.cell, params: rendered })).slice(0, 12);
  return {
    pdkId: pdk.id,
    pdkVersion: pdk.version,
    device: deviceId,
    library: pcell.library,
    libraryVersion: library.version,
    cell: pcell.cell,
    params: rendered,
    key,
    file: `${PCELL_DIR}/${safeName(deviceId)}-${key}.gds`,
    structure: `${safeName(deviceId)}_${key}`,
  };
}

/**
 * The cell for an instance: one handed over already (the project's, the cache's), else the
 * engine's. Null when the package names no PCell for the device; `{note}` when it names one
 * that cannot be drawn here (the generator then draws the device itself).
 */
export function resolvePcell(pdk: Pdk, deviceId: string, params: Record<string, number>): { record: PcellRecord } | { note: string; missingRuntime?: boolean; fix?: string } | null {
  let req: PcellRequest | null;
  try {
    req = pcellRequest(pdk, deviceId, params);
  } catch (e) {
    return { note: (e as Error).message };
  }
  if (!req) return null;
  const have = pcellRecordOf(pdk.id, req.file);
  if (have) return { record: have };
  const failed = failures.get(rkey(pdk.id, req.file));
  if (failed) return { note: failed.error, ...(failed.missingRuntime ? { missingRuntime: true } : {}), ...(failed.fix ? { fix: failed.fix } : {}) };
  const engine = engines.get(pdk.id);
  if (!engine) return { note: "no PCell engine runs here", missingRuntime: true };
  const got = engine(pdk, req);
  if ("error" in got) {
    failures.set(rkey(pdk.id, req.file), got);
    return { note: got.error, ...(got.missingRuntime ? { missingRuntime: true } : {}) };
  }
  providePcell(pdk.id, got.record, got.bytes);
  return { record: got.record };
}

/** The note for a device drawn by Latchworks instead of the foundry's PCell. */
export function pcellFallbackNote(instId: string, dev: PdkDevice, pdk: Pdk, why: { note: string; missingRuntime?: boolean; fix?: string }): string {
  const lib = devicePcell(pdk, dev.id)?.library.label ?? devicePcell(pdk, dev.id)?.pcell.library ?? "the foundry's library";
  return why.missingRuntime
    ? `${instId}: drawn by Latchworks, not by ${lib}: no Python with KLayout's module was found. Install the PCell runtime add-on (Help → Add-ons).`
    : `${instId}: drawn by Latchworks, not by ${lib}: ${why.note.replace(/\.$/, "")}. ${why.fix ?? "Check the parameters, or report it with the package."}`;
}

/** Why a project's cell differs from what this package would draw (another library or package version); null when it is current. */
export function pcellRecordNote(pdk: Pdk, record: PcellRecord): string | null {
  const lib = pdk.layout?.pcellLibraries?.[record.library];
  if (!lib) return `${record.file} was drawn by ${record.library}, which the ${pdk.id} package no longer names. It is kept as drawn; regenerate the layout to draw the device again.`;
  if (lib.version !== record.libraryVersion) return `${record.file} was drawn by ${record.library} ${record.libraryVersion}; ${lib.version} is installed. It is kept as drawn; regenerate the layout to draw it with the installed library.`;
  return null;
}

/**
 * Checks a record read from a project (hostile input: a hand-edited or damaged file). Returns
 * the problems; an empty list means the record can be used.
 */
export function pcellRecordProblems(rec: unknown, bytesSha256?: string): string[] {
  const r = rec as Partial<PcellRecord> | null;
  if (!r || typeof r !== "object" || Array.isArray(r)) return ["the record is not a JSON object"];
  const out: string[] = [];
  if (r.format !== PCELL_RECORD_FORMAT) out.push(`its format is ${JSON.stringify(r.format)}, not ${PCELL_RECORD_FORMAT}`);
  for (const k of ["device", "library", "libraryVersion", "cell", "key", "file", "structure", "sha256"] as const) if (typeof r[k] !== "string" || !r[k]) out.push(`it has no ${k}`);
  if (typeof r.file === "string" && !PCELL_FILE.test(r.file)) out.push(`its file ${JSON.stringify(r.file)} is not a ${PCELL_DIR}/<device>-<key>.gds name`);
  if (!r.pdk || typeof r.pdk.id !== "string" || typeof r.pdk.version !== "string") out.push("it names no PDK");
  const box = (b: unknown) => Array.isArray(b) && b.length === 4 && b.every((v) => typeof v === "number" && Number.isFinite(v));
  const pair = (g: unknown) => Array.isArray(g) && g.length === 2 && g.every((v) => Number.isInteger(v) && v >= 0 && v < 65536);
  if (!box(r.bbox)) out.push("its bbox is not four numbers");
  if (!Array.isArray(r.layers) || !r.layers.every((l) => l && pair(l.gds) && box(l.bbox))) out.push("its layers are not a list of GDS pairs and boxes");
  if (!Array.isArray(r.pins) || !r.pins.every((p) => p && typeof p.name === "string" && typeof p.term === "string" && pair(p.gds) && box(p.box))) out.push("its pins are not a list of names, GDS pairs and boxes");
  if (!r.params || typeof r.params !== "object" || Array.isArray(r.params)) out.push("it has no parameters");
  if (bytesSha256 && r.sha256 && r.sha256 !== bytesSha256) out.push(`its GDS has SHA-256 ${bytesSha256.slice(0, 12)}…, not the ${String(r.sha256).slice(0, 12)}… it records`);
  return out;
}

const toBox = (b: Nm4): Box => ({ x1: Math.min(b[0], b[2]), y1: Math.min(b[1], b[3]), x2: Math.max(b[0], b[2]), y2: Math.max(b[1], b[3]) });

/** GDS pair -> layout layer, for drawn shapes and for pins. */
function layerMaps(pdk: Pdk): { drawn: Map<string, LayerName>; pin: Map<string, LayerName> } {
  const drawn = new Map<string, LayerName>(), pin = new Map<string, LayerName>();
  for (const [name, l] of Object.entries(pdk.layout?.layers ?? {})) {
    if (!isLayer(name)) continue;
    if (!drawn.has(`${l.gds[0]}/${l.gds[1]}`)) drawn.set(`${l.gds[0]}/${l.gds[1]}`, name);
    if (l.pin) pin.set(`${l.pin[0]}/${l.pin[1]}`, name);
  }
  return { drawn, pin };
}

/**
 * The library cell that stands for a PCell's cell in a layout, as `foundryCellLayout` makes one
 * for a fixed foundry cell: its outline, its pins (the PCell's pin shapes of each device pin's
 * terminal, as conductors) and a keep-out box on each layout layer it draws on.
 */
export function pcellLayoutCell(pdk: Pdk, dev: PdkDevice, record: PcellRecord, params: Record<string, number>): LayoutCell {
  const found = devicePcell(pdk, dev.id);
  if (!found) throw new Error(`The ${pdk.id} package names no PCell for ${dev.id}.`);
  const { pcell } = found;
  const rules = deriveRules(pdk);
  const { drawn, pin } = layerMaps(pdk);
  const bb = toBox(record.bbox);
  const shapes: LayoutRect[] = [];
  const keepLayers = new Map<LayerName, Box>();
  for (const l of record.layers) {
    const layer = drawn.get(`${l.gds[0]}/${l.gds[1]}`);
    if (!layer || layer === "BOUNDARY") continue;
    const b = toBox(l.bbox);
    const was = keepLayers.get(layer);
    keepLayers.set(layer, was ? { x1: Math.min(was.x1, b.x1), y1: Math.min(was.y1, b.y1), x2: Math.max(was.x2, b.x2), y2: Math.max(was.y2, b.y2) } : b);
  }
  for (const [layer, b] of keepLayers) {
    const clearance = pcell.keepout?.[layer] ?? rules.minSpacing[layer] ?? 0;
    shapes.push({ id: newShapeId("k"), layer, x1: b.x1 - clearance, y1: b.y1 - clearance, x2: b.x2 + clearance, y2: b.y2 + clearance, role: "keepout" });
  }
  const pins: LayoutCell["pins"] = [];
  for (const [pinName, term] of Object.entries(pcell.pins)) {
    const hits = record.pins.filter((p) => p.term === term);
    if (!hits.length) throw new Error(`${pcell.library}'s ${pcell.cell} drew no pin of terminal ${term} (it drew ${[...new Set(record.pins.map((p) => p.term))].join(", ") || "none"}). Fix layout.devices.${dev.id}.pcell.pins in the package.`);
    // The largest shape of the terminal: where the risers land.
    const p = hits.map((h) => ({ h, b: toBox(h.box) })).sort((a, b) => (b.b.x2 - b.b.x1) * (b.b.y2 - b.b.y1) - (a.b.x2 - a.b.x1) * (a.b.y2 - a.b.y1))[0];
    const layer = pin.get(`${p.h.gds[0]}/${p.h.gds[1]}`) ?? drawn.get(`${p.h.gds[0]}/${p.h.gds[1]}`);
    if (!layer) throw new Error(`${pcell.library}'s ${pcell.cell} draws terminal ${term} on GDS ${p.h.gds.join("/")}, which the package maps to no layout layer. Add the layer's pin datatype to layout.layers in the package.`);
    if (!METAL_STACK.includes(layer)) throw new Error(`${pcell.library}'s ${pcell.cell} has terminal ${term} on ${layer}, not on a metal, so the generator cannot reach it`);
    shapes.push({ id: newShapeId("p"), layer, ...p.b, net: pinName, role: "pin" });
    pins.push({ name: pinName, net: pinName, layer, ...p.b });
  }
  shapes.push({ id: newShapeId("b"), layer: "BOUNDARY", ...bb, role: "cell" });
  const foundry: LayoutFoundry = {
    cell: `pcell:${dev.id}`,
    file: record.file,
    structure: record.structure,
    label: `${dev.label ?? dev.id}, drawn by ${found.library.label ?? pcell.library}`,
    ...(pcell.upright ? { upright: pcell.upright } : {}),
    device: dev.id,
    kind: dev.kind,
    roles: Object.fromEntries(dev.pins.map((p) => [p.name, p.role])),
    pcell: { library: record.library, cell: record.cell, key: record.key, libraryVersion: record.libraryVersion },
    params: Object.fromEntries(Object.entries(params).filter(([, v]) => Number.isFinite(v))),
  };
  return {
    name: record.structure,
    pdk: pdk.id,
    lambda: rules.lambda,
    shapes,
    labels: [],
    pins,
    devices: [],
    terminals: [],
    ports: [...new Set(pins.map((p) => p.name))],
    bbox: bb,
    rules,
    notes: [],
    foundry,
  };
}

/** The PCell cells a layout places (anywhere in its hierarchy), by file. */
export function pcellFilesOf(layout: LayoutCell): string[] {
  const out = new Set<string>();
  const walk = (c: LayoutCell) => {
    if (c.foundry?.pcell) out.add(c.foundry.file);
    for (const child of Object.values(c.library ?? {})) walk(child);
  };
  walk(layout);
  return [...out].sort();
}

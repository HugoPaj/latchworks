// Fixed ("opaque") foundry cells: bipolars, I/O pads and seal rings that the foundry drew and
// that are placed as they are. The PDK package declares each one (`layout.cells`: its GDS file
// and structure, outline, pins and keep-out); this module makes the library cell that stands
// for it in a layout, and holds the foundry's GDS bytes for export.
//
// Pure: the GDS bytes come in through `provideFoundryGds` or a loader the host registers
// (core/pdk-node.ts reads them from the installed PDK; the app fetches them from its backend).

import { gdsStructureTree, type GdsCell } from "./gds.ts";
import type { Pdk, PdkFoundryCell } from "./pdk.ts";
import { deriveRules, isLayer, newShapeId, type Box, type LayerName, type LayoutCell, type LayoutFoundry, type LayoutRect } from "./layout-types.ts";
import { layoutLibrary } from "./layout-spatial.ts";

const box = (b: [number, number, number, number]): Box => ({ x1: Math.min(b[0], b[2]), y1: Math.min(b[1], b[3]), x2: Math.max(b[0], b[2]), y2: Math.max(b[1], b[3]) });

const files = new Map<string, Uint8Array>();
const loaders = new Map<string, (file: string) => Uint8Array | null>();
const trees = new Map<string, { cells: GdsCell[]; dbUnit: number }>();
const key = (pdkId: string, file: string) => `${pdkId}\n${file}`;

/** Hands the bytes of a package's foundry GDS file to the exporter. */
export function provideFoundryGds(pdkId: string, file: string, bytes: Uint8Array): void {
  files.set(key(pdkId, file), bytes);
  for (const k of [...trees.keys()]) if (k.startsWith(key(pdkId, file) + "\n")) trees.delete(k);
}

/** Drops the bytes handed over for a file (a PCell's cell forgotten, core/pcell.ts). */
export function forgetFoundryGds(pdkId: string, file: string): void {
  files.delete(key(pdkId, file));
  for (const k of [...trees.keys()]) if (k.startsWith(key(pdkId, file) + "\n")) trees.delete(k);
}

/** Registers how to read a package's foundry GDS files on demand (null when not installed). */
export function registerFoundryLoader(pdkId: string, load: (file: string) => Uint8Array | null): void {
  loaders.set(pdkId, load);
}

/** The bytes of a foundry GDS file, if they were provided or can be loaded. */
export function foundryGdsBytes(pdkId: string, file: string): Uint8Array | null {
  const k = key(pdkId, file);
  let b = files.get(k);
  if (!b) {
    const loaded = loaders.get(pdkId)?.(file);
    if (loaded) {
      b = loaded;
      files.set(k, b);
    }
  }
  return b ?? null;
}

/**
 * Large foundry cell files ship compressed in the desktop app's bundle: a file of a package's
 * tech folder bigger than `PACK_OVER_BYTES` is stored as `<file>.br` (Brotli, which the app's
 * backend already links and Node has built in), and every reader unpacks it on the fly.
 */
export const PACKED_SUFFIX = ".br";
export const PACK_OVER_BYTES = 1_000_000;

/**
 * The SHA-256 the package pins for a file of its installed tech folder (`cells/...`): the
 * `sha256` of the `subset` that makes it. Null when the package pins none for that file.
 */
export function pinnedTechFileSha256(pdk: Pick<Pdk, "sources">, file: string): string | null {
  const norm = (p: string) => p.split("/").filter((x) => x && x !== ".").join("/");
  const want = norm(`tech/${file}`);
  for (const src of pdk.sources ?? []) for (const sub of src.subset ?? []) if (sub.sha256 && norm(`${src.dest}/${sub.to}`) === want) return sub.sha256.toLowerCase();
  return null;
}

/** The message for a foundry file whose bytes do not match the package's pinned SHA-256. */
export function foundryFileMismatch(pdkId: string, file: string, want: string, got: string): string {
  return `The foundry cell file ${file} of the ${pdkId} package is damaged or from another version (SHA-256 ${got.slice(0, 12)}…, the package pins ${want.slice(0, 12)}…). Reinstall the PDK (or run \`npm run setup ${pdkId}\`), then try again.`;
}

/** The foundry cells a layout places (anywhere in its hierarchy). */
export function foundryCellsOf(layout: LayoutCell): LayoutFoundry[] {
  const seen = new Map<string, LayoutFoundry>();
  for (const c of [...layoutLibrary(layout), layout]) if (c.foundry) seen.set(`${c.foundry.file}\n${c.foundry.structure}`, c.foundry);
  return [...seen.values()];
}

/** The files a layout needs from the installed package that are not loaded yet: its foundry cells' GDS, and a pad ring's netlist. */
export function missingFoundryFiles(pdkId: string, layout: LayoutCell, extra: string[] = []): string[] {
  const files = [...foundryCellsOf(layout).filter((f) => !f.drawn).map((f) => f.file), ...extra];
  return [...new Set(files)].filter((f) => f && !foundryGdsBytes(pdkId, f));
}

/**
 * The foundry's structure (and every structure it places, children first), each with its
 * original bytes. Throws, saying what to do, when the GDS file is not installed.
 */
export function foundryStructures(pdkId: string, f: Pick<LayoutFoundry, "file" | "structure" | "drawn"> & Partial<Pick<LayoutFoundry, "cell" | "macro">>): GdsCell[] {
  if (f.drawn) return [f.drawn];
  const k = `${key(pdkId, f.file)}\n${f.structure}`;
  const hit = trees.get(k);
  if (hit) return hit.cells;
  const bytes = foundryGdsBytes(pdkId, f.file);
  if (!bytes && f.macro)
    throw new Error(`The macro ${f.cell}'s GDS is not loaded. Run from the project folder, so its macros/${f.cell}/ files are read, or harden or import the macro again.`);
  if (!bytes)
    throw new Error(`The foundry cell ${f.structure} needs ${f.file} from the ${pdkId} package, which is not installed. Run \`npm run setup ${pdkId}\` (or reinstall the PDK in the app), then export again.`);
  const tree = gdsStructureTree(bytes, f.structure);
  if (Math.abs(tree.dbUnit - 1e-9) > 1e-15) throw new Error(`${f.file} uses a ${tree.dbUnit * 1e9} nm database unit; foundry cells must use 1 nm. Convert the file (KLayout: File, Save As, database unit 0.001) and declare that one in the package.`);
  trees.set(k, tree);
  return tree.cells;
}

/** The package's declaration of a foundry cell; throws when there is none. */
export function pdkFoundryCell(pdk: Pdk, id: string): PdkFoundryCell {
  const c = pdk.layout?.cells?.[id];
  if (!c) throw new Error(`The ${pdk.manifest.name} package declares no foundry cell "${id}". Add it under layout.cells in its pdk.json (docs/pdk-package-format.md).`);
  return c;
}

/**
 * The library cell that stands for a foundry cell in a layout: named after the foundry's
 * structure, with its outline, its pins (pieces of the foundry's metal, as conductors) and a
 * keep-out box on each layer it occupies. Its real geometry is written only at export.
 */
export function foundryCellLayout(pdk: Pdk, id: string): LayoutCell {
  const decl = pdkFoundryCell(pdk, id);
  const rules = deriveRules(pdk);
  const bb = box(decl.bbox);
  const shapes: LayoutRect[] = [];
  for (const [layer, k] of Object.entries(decl.keepout)) {
    if (!isLayer(layer)) throw new Error(`Foundry cell ${id} keeps layer "${layer}" clear, which is not a layout layer. Use one of the layout layer names (MET1, DIFF, ...) in its pdk.json.`);
    const clearance = typeof k === "number" ? k : k.clearance;
    const kb = typeof k === "number" ? bb : box(k.box);
    shapes.push({ id: newShapeId("k"), layer, x1: kb.x1 - clearance, y1: kb.y1 - clearance, x2: kb.x2 + clearance, y2: kb.y2 + clearance, role: "keepout" });
  }
  const pins = decl.pins.map((p) => {
    if (!isLayer(p.layer)) throw new Error(`Foundry cell ${id}: pin ${p.name} is on "${p.layer}", which is not a layout layer. Fix its pdk.json.`);
    const b = box(p.box);
    shapes.push({ id: newShapeId("p"), layer: p.layer, ...b, net: p.name, role: "pin" });
    return { name: p.name, net: p.name, layer: p.layer as LayerName, ...b };
  });
  shapes.push({ id: newShapeId("b"), layer: "BOUNDARY", ...bb, role: "cell" });
  const dev = decl.device ? pdk.devices.find((d) => d.id === decl.device) : undefined;
  if (decl.device && !dev) throw new Error(`Foundry cell ${id} is device "${decl.device}", which the package does not define. Fix its pdk.json.`);
  const foundry: LayoutFoundry = {
    cell: id,
    file: decl.file,
    structure: decl.structure,
    ...(decl.label ? { label: decl.label } : {}),
    ...(decl.upright ? { upright: decl.upright } : {}),
    ...(dev ? { device: dev.id, kind: dev.kind, roles: Object.fromEntries(dev.pins.map((p) => [p.name, p.role])) } : {}),
    ...(decl.pins.some((p) => p.substrate) ? { substratePins: decl.pins.filter((p) => p.substrate).map((p) => p.name) } : {}),
  };
  return {
    name: decl.structure,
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

/**
 * Where an instance's parameters differ from the ones a foundry cell was drawn with
 * (`layout.cells.<id>.params`), as "le=2.5 (the cell has le=1)"; empty when the cell fits.
 */
export function foundryCellMismatch(pdk: Pdk, id: string, params: Record<string, number>): string[] {
  const want = pdk.layout?.cells?.[id]?.params ?? {};
  const out: string[] = [];
  for (const [k, v] of Object.entries(want)) {
    const got = params[k];
    if (got === undefined || Math.abs(got - v) > 1e-9 * Math.max(1, Math.abs(v))) out.push(`${k}=${got ?? "unset"} (the cell has ${k}=${v})`);
  }
  return out;
}

/** The layers a foundry cell keeps clear, and the metals among them (the router climbs above those). */
export function foundryKeepoutLayers(cell: LayoutCell): LayerName[] {
  return [...new Set(cell.shapes.filter((s) => s.role === "keepout").map((s) => s.layer))];
}


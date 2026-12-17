// Node-only: locating, loading and persisting PDK packages and their installed data.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import type { Pdk, PdkPlugin } from "./pdk.ts";
import { validateCustomPdk } from "./pdk-migrate.ts";
import { createHash } from "node:crypto";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";
import { symbolsFromFiles } from "./model/pdk-symbol.ts";
import { foundryFileMismatch, PACK_OVER_BYTES, PACKED_SUFFIX, pinnedTechFileSha256, registerFoundryLoader } from "./foundry-cells.ts";
import { pluginPdkPackages, pluginSymbolDirs } from "./plugins-installed.ts";
import { enablePcells } from "./pcell-node.ts";

const BUNDLED_PDK_IDS = ["sky130", "gf180mcu", "ihp-sg13g2"] as const;
const SAFE_PDK_ID = /^[a-z0-9][a-z0-9._-]*$/;

export interface LoadedPdk extends Pdk {
  /** Folder holding pdk.json. */
  packageDir: string;
  /** Folder holding the fetched model files and compiled plug-ins. */
  dataDir: string;
}

/**
 * The installed desktop app's resources folder (ngspice/, pdks/, pdk-data/, as assembled by
 * tools/bundle.ts), when this code runs from it: the bundled MCP server sets
 * LATCHWORKS_RESOURCES before anything else runs, and the Tauri backend honours the same
 * variable. Null in a checkout, where engines and PDK data come from the setup cache.
 */
export function resourcesRoot(): string | null {
  const dir = process.env.LATCHWORKS_RESOURCES;
  return dir ? resolve(dir) : null;
}

export function cacheRoot(): string {
  return resolve(process.env.LATCHWORKS_CACHE ?? join(homedir(), ".cache", "latchworks"));
}

export function platformKey(): string {
  return `${process.platform}-${process.arch}`;
}

export function pdksDir(): string {
  const res = resourcesRoot();
  return res ? join(res, "pdks") : resolve(import.meta.dirname, "..", "pdks");
}

export function customPdksDir(): string {
  return resolve(process.env.LATCHWORKS_CUSTOM_PDKS_DIR || join(homedir(), ".latchworks", "pdks"));
}

function assertSafePdkId(id: string): string {
  if (typeof id !== "string" || !SAFE_PDK_ID.test(id) || id.includes("..") || id.includes("/") || id.includes("\\")) {
    throw new Error(`Invalid PDK id "${String(id)}": use lower-case letters, digits, '.', '_' or '-', with no path separators.`);
  }
  return id;
}

function safeChildDir(root: string, id: string): string {
  assertSafePdkId(id);
  const base = resolve(root);
  const target = resolve(base, id);
  const rel = relative(base, target);
  if (!rel || rel.startsWith("..") || rel.includes("/") || rel.includes("\\")) {
    throw new Error(`Invalid PDK id "${id}": path escapes PDKs directory.`);
  }
  return target;
}

export function isBundledPdk(id: string): boolean {
  if (!SAFE_PDK_ID.test(id)) return false;
  return (BUNDLED_PDK_IDS as readonly string[]).includes(id) || existsSync(join(pdksDir(), id, "pdk.json"));
}

export function listCustomPdkIds(): string[] {
  const dir = customPdksDir();
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    if (!SAFE_PDK_ID.test(id) || id.includes("..") || isBundledPdk(id)) continue;
    const file = join(dir, id, "pdk.json");
    if (!existsSync(file)) continue;
    try {
      const checked = validateCustomPdk(readFileSync(file, "utf8"));
      if (checked.ok && checked.pdk.id === id) out.push(id);
    } catch {
      // Ignore malformed custom PDKs so one broken file never breaks the app.
    }
  }
  return out.sort();
}

/**
 * Every installed package's id: the bundled ones, the custom ones, then those of enabled
 * plug-ins (core/plugins-installed.ts). A plug-in's package of a bundled id replaces the bundled
 * one (an update installed from a marketplace); a custom one keeps its place.
 */
export function listPdkIds(): string[] {
  const bundled = BUNDLED_PDK_IDS.filter((d) => existsSync(join(pdksDir(), d, "pdk.json")));
  const custom = listCustomPdkIds();
  const fromPlugins = pluginPdkPackages().map((p) => p.id).filter((id) => SAFE_PDK_ID.test(id) && !(bundled as string[]).includes(id) && !custom.includes(id));
  return [...bundled, ...custom, ...fromPlugins];
}

/**
 * Where a plug-in's package keeps its models and decks: its own `data/` folder when it ships one,
 * else the bundled package's data when it is the same package at the same version (the app's
 * resources or the setup cache), else the setup cache's place for it.
 */
export function pluginPdkDataDir(pkg: { id: string; dir: string; version: string }): string {
  if (existsSync(join(pkg.dir, "data"))) return join(pkg.dir, "data");
  const bundledFile = join(pdksDir(), pkg.id, "pdk.json");
  const res = resourcesRoot();
  if (res && existsSync(bundledFile)) {
    try {
      if ((JSON.parse(readFileSync(bundledFile, "utf8")) as Pdk).version === pkg.version) return join(res, "pdk-data", pkg.id);
    } catch {}
  }
  return join(cacheRoot(), "pdks", pkg.id, pkg.version);
}

/**
 * A file of an installed package, read as it is or, when only its compressed copy is there
 * (the desktop app's bundle ships large foundry files as `<file>.br`), unpacked. Null when
 * neither exists.
 */
export function readPackedFile(path: string): Uint8Array | null {
  if (existsSync(path)) return new Uint8Array(readFileSync(path));
  if (existsSync(path + PACKED_SUFFIX)) return new Uint8Array(brotliDecompressSync(readFileSync(path + PACKED_SUFFIX), { maxOutputLength: 2 ** 31 - 1 }));
  return null;
}

/**
 * Replaces each file over `overBytes` below `dir` with `<file>.br` (Brotli, quality 11, 16 MB
 * window), after checking that it unpacks to the same bytes; tools/bundle.ts runs it on each
 * package's `tech/cells`. Packing the pad library takes about 40 s, so with `cacheDir` the
 * packed bytes are kept there, keyed by the file's SHA-256, and checked again when reused.
 */
export function packLargeFiles(dir: string, cacheDir?: string, overBytes = PACK_OVER_BYTES): { file: string; bytes: number; packed: number }[] {
  const done: { file: string; bytes: number; packed: number }[] = [];
  const unpack = (b: Buffer) => {
    try {
      return brotliDecompressSync(b, { maxOutputLength: 2 ** 31 - 1 });
    } catch {
      return Buffer.alloc(0);
    }
  };
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      done.push(...packLargeFiles(full, cacheDir, overBytes).map((p) => ({ ...p, file: `${e.name}/${p.file}` })));
      continue;
    }
    if (!e.isFile() || e.name.endsWith(PACKED_SUFFIX)) continue;
    const raw = readFileSync(full);
    if (raw.length <= overBytes) continue;
    const cached = cacheDir ? join(cacheDir, createHash("sha256").update(raw).digest("hex") + PACKED_SUFFIX) : null;
    let packed = cached && existsSync(cached) ? readFileSync(cached) : null;
    if (!packed || !unpack(packed).equals(raw)) {
      packed = brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11, [zlibConstants.BROTLI_PARAM_LGWIN]: 24, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
      if (!unpack(packed).equals(raw)) throw new Error(`Packing ${full} did not give back the same bytes. Run the bundle again; if it repeats, report it.`);
      if (cached) {
        mkdirSync(cacheDir!, { recursive: true });
        writeFileSync(cached, packed);
      }
    }
    writeFileSync(full + PACKED_SUFFIX, packed);
    rmSync(full);
    done.push({ file: e.name, bytes: raw.length, packed: packed.length });
  }
  return done;
}

/**
 * A foundry file of a package's tech folder (`cells/...`), unpacked if needed and checked
 * against the SHA-256 the package pins for it. Null when it is not installed or the path leaves
 * the tech folder; throws, saying what to do, when the bytes do not match.
 */
export function readTechFile(pdk: Pick<LoadedPdk, "id" | "dataDir" | "sources">, file: string): Uint8Array | null {
  const tech = resolve(pdk.dataDir, "tech");
  const path = resolve(tech, file);
  const rel = relative(tech, path);
  if (!rel || rel.startsWith("..") || resolve(rel) === rel) return null;
  const bytes = readPackedFile(path);
  if (!bytes) return null;
  const want = pinnedTechFileSha256(pdk, file);
  if (want) {
    const got = createHash("sha256").update(bytes).digest("hex");
    if (got !== want) throw new Error(foundryFileMismatch(pdk.id, file, want, got));
  }
  return bytes;
}

/**
 * The package's `symbols/<name>.json` and xschem `symbols/<name>.sym` files read into
 * `symbols` (core/model/pdk-symbol.ts); an entry pdk.json gives itself wins.
 */
export function withSymbolFiles<T extends Pdk>(pdk: T, packageDir: string): T {
  return withSymbolDir(pdk, join(packageDir, "symbols"));
}

/** A folder's `<name>.json` and `<name>.sym` symbol files read into the package's `symbols`; an entry it already has wins. */
export function withSymbolDir<T extends Pdk>(pdk: T, dir: string): T {
  if (!existsSync(dir)) return pdk;
  const files: Record<string, string> = {};
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isFile() && /\.(json|sym)$/.test(e.name)) files[e.name] = readFileSync(join(dir, e.name), "utf8");
  return Object.keys(files).length ? { ...pdk, symbols: symbolsFromFiles(files, pdk.symbols) } : pdk;
}

/** The symbols folders of enabled plug-ins for this package read in after the package's own (core/plugins-installed.ts). */
function withPluginSymbols<T extends Pdk>(pdk: T): T {
  let out = pdk;
  for (const dir of pluginSymbolDirs(pdk.id)) out = withSymbolDir(out, dir);
  return out;
}

/** Lets the GDS exporter read the package's foundry cells (`layout.cells`) from its installed tech folder. */
function withFoundryCells(pdk: LoadedPdk): LoadedPdk {
  registerFoundryLoader(pdk.id, (file) => readTechFile(pdk, file));
  // A package that names foundry PCells draws them with Python here (core/pcell-node.ts).
  enablePcells(pdk);
  return pdk;
}

export function loadPdk(id: string): LoadedPdk {
  assertSafePdkId(id);
  // An enabled plug-in's package first: installing one of a bundled id is how it is updated.
  const fromPlugin = pluginPdkPackages().find((p) => p.id === id);
  if (fromPlugin) {
    const checked = validateCustomPdk(readFileSync(fromPlugin.file, "utf8"));
    if (!checked.ok) throw new Error(`The plug-in ${fromPlugin.plugin}'s PDK "${id}" is invalid: ${checked.errors.join("; ")}`);
    return withFoundryCells(withPluginSymbols(withSymbolFiles({ ...checked.pdk, packageDir: fromPlugin.dir, dataDir: pluginPdkDataDir(fromPlugin) }, fromPlugin.dir)));
  }
  const bundledDir = safeChildDir(pdksDir(), id);
  const bundledFile = join(bundledDir, "pdk.json");
  if (existsSync(bundledFile)) {
    const pdk = JSON.parse(readFileSync(bundledFile, "utf8")) as Pdk;
    if (pdk.id !== id) throw new Error(`PDK package folder "${id}" declares id "${pdk.id}"`);
    const res = resourcesRoot();
    return withFoundryCells(withPluginSymbols(withSymbolFiles({ ...pdk, packageDir: bundledDir, dataDir: res ? join(res, "pdk-data", pdk.id) : join(cacheRoot(), "pdks", pdk.id, pdk.version) }, bundledDir)));
  }
  const customDir = safeChildDir(customPdksDir(), id);
  const customFile = join(customDir, "pdk.json");
  if (existsSync(customFile)) {
    const checked = validateCustomPdk(readFileSync(customFile, "utf8"));
    if (!checked.ok) throw new Error(`Custom PDK "${id}" is invalid: ${checked.errors.join("; ")}`);
    if (checked.pdk.id !== id) throw new Error(`Custom PDK folder "${id}" declares id "${checked.pdk.id}"`);
    return withFoundryCells(withPluginSymbols(withSymbolFiles({ ...checked.pdk, packageDir: customDir, dataDir: join(cacheRoot(), "pdks", checked.pdk.id, checked.pdk.version) }, customDir)));
  }
  throw new Error(`No PDK package named "${id}" (looked for ${bundledFile}, ${customFile} and the installed plug-ins)`);
}

/**
 * A package read from a pdk.json outside the installed ones (a plug-in being tested), as `loadPdk`
 * reads a plug-in's: validated, its symbols read in, its data in its own data/ folder, else where
 * `pluginPdkDataDir` finds it.
 */
export function loadPdkFile(file: string): LoadedPdk {
  const checked = validateCustomPdk(readFileSync(file, "utf8"));
  if (!checked.ok) throw new Error(`${file} is not a valid PDK package: ${checked.errors.join("; ")}`);
  const dir = dirname(resolve(file));
  return withFoundryCells(withPluginSymbols(withSymbolFiles({ ...checked.pdk, packageDir: dir, dataDir: pluginPdkDataDir({ id: checked.pdk.id, dir, version: checked.pdk.version }) }, dir)));
}

/** Validates and persists a custom pdk.json into the custom PDKs directory so it survives reload. */
export function saveCustomPdk(pdkJson: string): LoadedPdk {
  const checked = validateCustomPdk(pdkJson);
  if (!checked.ok) throw new Error(`Invalid custom PDK: ${checked.errors.join("; ")}`);
  const id = assertSafePdkId(checked.pdk.id);
  if (isBundledPdk(id)) throw new Error(`Cannot overwrite bundled PDK "${id}". Choose a different id.`);
  const targetDir = safeChildDir(customPdksDir(), id);
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(targetDir, "pdk.json"), JSON.stringify(checked.pdk, null, 2) + "\n", "utf8");
  return loadPdk(id);
}

/** Deletes a persisted custom PDK by id. Refuses bundled PDKs and unsafe ids. */
export function deleteCustomPdk(id: string): boolean {
  assertSafePdkId(id);
  if (isBundledPdk(id)) throw new Error(`Cannot delete bundled PDK "${id}".`);
  const targetDir = safeChildDir(customPdksDir(), id);
  if (!existsSync(targetDir)) return false;
  rmSync(targetDir, { recursive: true, force: true });
  return true;
}

/** Where the PDK's sign-off decks are installed ("{tech}" in a sign-off job). */
export function techDir(pdk: LoadedPdk): string {
  return join(pdk.dataDir, "tech").replace(/\\/g, "/");
}

export function modelsDir(pdk: LoadedPdk): string {
  return join(pdk.dataDir, "models").replace(/\\/g, "/");
}

export function pluginPath(pdk: LoadedPdk, plugin: PdkPlugin): string {
  // The app bundle is built for one platform, so its plug-ins sit directly in plugins/.
  const res = resourcesRoot();
  if (res && resolve(pdk.dataDir) === join(res, "pdk-data", pdk.id)) return join(pdk.dataDir, "plugins", `${plugin.id}.osdi`);
  return join(pdk.dataDir, "plugins", platformKey(), `${plugin.id}.osdi`);
}

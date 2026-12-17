// Node-only: `cli pdk import`. Reads the foundry's files (a .lyp, .lyt and .map, an xschem
// symbol folder, a SPICE model folder), builds the package with core/pdk-import.ts, writes
// pdk.json, symbols/ and the model files under data/models/, then checks the package as
// `pdk check` does.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { checkPdkPackage, type PdkPackageCheck } from "./pdk-check-node.ts";
import { importPdk, type PdkImportFile, type PdkImportReport } from "./pdk-import.ts";
import { parseLyt } from "./pdk-import-layers.ts";

export interface PdkImportOptions {
  /** The package folder to write. */
  dir: string;
  lyp?: string;
  lyt?: string;
  map?: string;
  /** An xschem symbol folder (its .sym files). */
  symbols?: string;
  /** A folder of SPICE model files (read with its sub-folders). */
  models?: string;
  id?: string;
  name?: string;
  supply?: number;
  /** Write over a package already in the folder. */
  force?: boolean;
}

/** A bad request: the CLI's exit 2, with what to do. */
export class PdkImportError extends Error {}

export interface PdkImportRun {
  dir: string;
  report: PdkImportReport;
  check: PdkPackageCheck;
  /** Files written, relative to the folder. */
  written: string[];
}

const MODEL_EXT = /\.(lib|spice|sp|cir|inc|mod|scs|l)$/i;
const MAX_FILE = 64 * 1024 * 1024;

function readText(path: string, what: string): PdkImportFile {
  if (!existsSync(path) || !statSync(path).isFile()) throw new PdkImportError(`The ${what} ${path} does not exist. Check the path.`);
  if (statSync(path).size > MAX_FILE) throw new PdkImportError(`The ${what} ${path} is over 64 MB. Give the foundry's own file.`);
  return { file: path, text: readFileSync(path, "utf8") };
}

function folder(path: string, what: string): string {
  const dir = resolve(path);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new PdkImportError(`The ${what} folder ${path} does not exist. Check the path.`);
  return dir;
}

/** The model files under a folder, by path relative to it, sub-folders included (at most 2 000 files). */
function modelFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  const walk = (d: string, depth: number) => {
    if (depth > 8) return;
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && MODEL_EXT.test(e.name) && statSync(p).size <= MAX_FILE) {
        if (++count > 2000) throw new PdkImportError(`The models folder ${dir} holds over 2 000 model files. Give the folder of the foundry's ngspice models.`);
        out[relative(dir, p).split("\\").join("/")] = readFileSync(p, "utf8");
      }
    }
  };
  walk(dir, 0);
  return out;
}

const ID = /^[a-z0-9][a-z0-9._-]*$/;

export function runPdkImport(o: PdkImportOptions): PdkImportRun {
  const dir = resolve(o.dir);
  if (existsSync(dir) && !statSync(dir).isDirectory()) throw new PdkImportError(`${o.dir} is a file. Give a folder for the package.`);
  if (existsSync(join(dir, "project.json"))) throw new PdkImportError(`${o.dir} is a project folder. Give a new folder for the package.`);
  if (existsSync(join(dir, "pdk.json")) && !o.force) throw new PdkImportError(`${o.dir} already holds a package. Give a new folder, or --force to write over it.`);
  if (!o.lyp && !o.lyt && !o.symbols && !o.models) throw new PdkImportError("Nothing to import. Give --lyp or --lyt, --symbols, or --models.");
  const id = o.id ?? basename(dir).toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^[^a-z0-9]+/, "");
  if (!ID.test(id)) throw new PdkImportError(`"${id}" is not a package id. Give --id in lower-case letters, digits, ".", "_" or "-".`);
  if (o.supply !== undefined && !(Number.isFinite(o.supply) && o.supply > 0 && o.supply < 1000)) throw new PdkImportError(`--supply must be the core voltage in volts, such as 1.8.`);

  // The .lyt names its .lyp and .map; they are looked for beside it when not given.
  const lyt = o.lyt ? readText(resolve(o.lyt), "technology file") : undefined;
  const info = lyt ? parseLyt(lyt.text) : undefined;
  const beside = (name: string | undefined, ext: string): string | undefined => {
    if (!lyt) return undefined;
    const d = dirname(lyt.file);
    if (name && existsSync(join(d, basename(name)))) return join(d, basename(name));
    const found = readdirSync(d).filter((f) => f.toLowerCase().endsWith(ext)).sort();
    return found.length === 1 ? join(d, found[0]) : undefined;
  };
  const lypPath = o.lyp ? resolve(o.lyp) : beside(info?.lyp, ".lyp");
  if (lyt && !lypPath) throw new PdkImportError(`No .lyp beside ${o.lyt}. Give --lyp.`);
  const mapPath = o.map ? resolve(o.map) : beside(info?.map, ".map");
  const lyp = lypPath ? readText(lypPath, "layer properties file") : undefined;
  const map = mapPath ? readText(mapPath, "layer map") : undefined;

  const symbolsDir = o.symbols ? folder(o.symbols, "symbols") : undefined;
  const symbols: Record<string, string> = {};
  if (symbolsDir) {
    // Plain files only, as for the models: a link (broken, or out of the folder) is not followed.
    for (const e of readdirSync(symbolsDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(symbolsDir, e.name);
      if (e.isFile() && e.name.endsWith(".sym") && statSync(p).size <= MAX_FILE) symbols[e.name.slice(0, -4)] = readFileSync(p, "utf8");
    }
    if (!Object.keys(symbols).length) throw new PdkImportError(`${o.symbols} holds no .sym files. Give the xschem symbol library's folder.`);
  }
  const modelsDir = o.models ? folder(o.models, "models") : undefined;
  const models = modelsDir ? modelFiles(modelsDir) : {};
  if (modelsDir && !Object.keys(models).length) throw new PdkImportError(`${o.models} holds no SPICE model files. Give the folder of the foundry's ngspice models.`);

  const result = importPdk({
    id,
    ...(o.name ? { name: o.name } : {}),
    ...(o.supply !== undefined ? { supply: o.supply } : {}),
    ...(lyp ? { lyp } : {}),
    ...(lyt ? { lyt } : {}),
    ...(map ? { map } : {}),
    ...(symbolsDir ? { symbols, symbolLibrary: basename(symbolsDir) } : {}),
    ...(modelsDir ? { models } : {}),
  });

  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  if (Object.keys(result.symbols).length) mkdirSync(join(dir, "symbols"), { recursive: true });
  for (const [name, text] of Object.entries(result.symbols)) {
    writeFileSync(join(dir, "symbols", `${name}.sym`), text);
    written.push(`symbols/${name}.sym`);
  }
  // The model files, so the package simulates on its own (data/ beside pdk.json is a package's own data).
  for (const rel of Object.keys(models)) {
    const to = join(dir, "data", "models", rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(modelsDir!, rel), to);
    written.push(`data/models/${rel}`);
  }
  // pdk.json last, so a write that fails part way leaves no package that looks finished.
  writeFileSync(join(dir, "pdk.json"), JSON.stringify(result.pdk, null, 2) + "\n");
  written.push("pdk.json");
  return { dir, report: result.report, check: checkPdkPackage(join(dir, "pdk.json")), written };
}

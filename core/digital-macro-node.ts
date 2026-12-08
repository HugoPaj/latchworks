// Reads and writes a hardened macro's folder, `macros/<cell>/` in a project: macro.json and
// <cell>.gds, .lef, .cdl, .lib and (when it can simulate behaviourally) .v. Node only; the
// contract itself is core/digital-macro.ts.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep, isAbsolute } from "node:path";
import { computeMacroContentHash, macroManifestProblem, type LocalMacroInfo, type MacroFiles, type MacroManifest } from "./digital-macro.ts";

const CELL_NAME = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/** The folder of a macro in a project, refusing any name that would leave `macros/`. */
export function macroDir(projectDir: string, cellName: string): string {
  if (!CELL_NAME.test(cellName)) throw new Error(`"${cellName}" is not a macro cell name (letters, digits and underscores, starting with a letter). Rename the macro, then save it again.`);
  const base = resolve(projectDir, "macros");
  const dir = resolve(base, cellName);
  const rel = relative(base, dir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes(sep)) throw new Error(`The macro ${cellName} would be stored outside the project's macros folder. Rename it, then save it again.`);
  return dir;
}

/** Views written beside the macro that are not part of its content hash. */
export interface MacroExtraViews {
  /** Parasitics of the routed wiring, `<cell>.spef`. */
  spef?: string;
  /** Delays of the routed wiring, `<cell>.sdf`. */
  sdf?: string;
}

/**
 * Writes `macros/<cell>/` (into a staging folder first, then renamed into place, so a failed
 * write leaves the old copy). Refuses files whose hash is not the manifest's.
 */
export function writeMacroDir(projectDir: string, manifest: MacroManifest, files: MacroFiles, extra: MacroExtraViews = {}): string {
  const problem = macroManifestProblem(manifest);
  if (problem) throw new Error(problem);
  const hash = computeMacroContentHash(files);
  if (hash !== manifest.contentHash) throw new Error(`The files of ${manifest.cellName} hash to ${hash.slice(0, 12)}…, but its manifest says ${manifest.contentHash.slice(0, 12)}…. Import or harden the macro again so the manifest describes these files.`);
  const dir = macroDir(projectDir, manifest.cellName);
  const stage = `${dir}.tmp-${process.pid}`;
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const c = manifest.cellName;
  writeFileSync(join(stage, `${c}.gds`), files.gds);
  writeFileSync(join(stage, `${c}.lef`), files.lef);
  writeFileSync(join(stage, `${c}.cdl`), files.cdl);
  writeFileSync(join(stage, `${c}.lib`), files.lib);
  if (files.verilog !== undefined && manifest.behavioralVerilogFile) writeFileSync(join(stage, manifest.behavioralVerilogFile), files.verilog);
  if (files.xspice !== undefined && manifest.xspiceModelFile) writeFileSync(join(stage, manifest.xspiceModelFile), files.xspice);
  if (extra.spef !== undefined) writeFileSync(join(stage, `${c}.spef`), extra.spef);
  if (extra.sdf !== undefined) writeFileSync(join(stage, `${c}.sdf`), extra.sdf);
  writeFileSync(join(stage, "macro.json"), JSON.stringify(manifest, null, 2) + "\n");
  const old = `${dir}.old-${process.pid}`;
  if (existsSync(dir)) renameSync(dir, old);
  try {
    renameSync(stage, dir);
  } catch (e) {
    if (existsSync(old)) renameSync(old, dir);
    rmSync(stage, { recursive: true, force: true });
    throw e;
  }
  rmSync(old, { recursive: true, force: true });
  return dir;
}

/** What `readMacroDir` found: the manifest, the files, and whether they still have the manifest's hash. */
export interface MacroDirContents {
  manifest: MacroManifest;
  files: MacroFiles;
  /** The hash of the files as they are on disk. */
  contentHash: string;
  /** False when a file was changed after the manifest was written: the macro is stale. */
  hashOk: boolean;
}

/** Reads `macros/<cell>/`; null when the project has no such macro. Throws, saying what to do, on a broken folder. */
export function readMacroDir(projectDir: string, cellName: string): MacroDirContents | null {
  const dir = macroDir(projectDir, cellName);
  if (!existsSync(join(dir, "macro.json"))) return null;
  let manifest: MacroManifest;
  try {
    manifest = JSON.parse(readFileSync(join(dir, "macro.json"), "utf8"));
  } catch (e) {
    throw new Error(`macros/${cellName}/macro.json is not valid JSON (${(e as Error).message}). Import or harden the macro again.`);
  }
  const problem = macroManifestProblem(manifest);
  if (problem) throw new Error(problem);
  if (manifest.cellName !== cellName) throw new Error(`macros/${cellName}/macro.json describes ${manifest.cellName}. Rename the folder to macros/${manifest.cellName}/, or import the macro again.`);
  const file = (ext: string) => {
    const p = join(dir, `${cellName}.${ext}`);
    if (!existsSync(p)) throw new Error(`macros/${cellName}/ has no ${cellName}.${ext}. Fetch the macro from the host or import it again.`);
    return p;
  };
  const files: MacroFiles = {
    gds: new Uint8Array(readFileSync(file("gds"))),
    lef: readFileSync(file("lef"), "utf8"),
    cdl: readFileSync(file("cdl"), "utf8"),
    lib: readFileSync(file("lib"), "utf8"),
  };
  if (manifest.behavioralVerilogFile) {
    const v = macroDir(projectDir, cellName) + sep + manifest.behavioralVerilogFile;
    if (manifest.behavioralVerilogFile.includes("/") || manifest.behavioralVerilogFile.includes("\\") || !existsSync(v)) throw new Error(`macros/${cellName}/ names behavioural Verilog ${manifest.behavioralVerilogFile}, which is not in the folder. Import the macro again with its Verilog.`);
    files.verilog = readFileSync(v, "utf8");
  }
  if (manifest.xspiceModelFile) {
    const x = macroDir(projectDir, cellName) + sep + manifest.xspiceModelFile;
    if (manifest.xspiceModelFile.includes("/") || manifest.xspiceModelFile.includes("\\") || !existsSync(x)) throw new Error(`macros/${cellName}/ names XSPICE model ${manifest.xspiceModelFile}, which is not in the folder. Harden the macro again with xspice: true.`);
    files.xspice = readFileSync(x, "utf8");
  }
  const contentHash = computeMacroContentHash(files);
  return { manifest, files, contentHash, hashOk: contentHash === manifest.contentHash };
}

/**
 * Every macro folder of a project (`macros/<cell>/` with a macro.json; links and staging folders
 * skipped) with its manifest and the hash of its files as they are. Never throws on one broken
 * folder: its `problem` says what to do. Mirrors `list_macros` in app/src-tauri/src/macros.rs.
 */
export function listMacroDirs(projectDir: string): LocalMacroInfo[] {
  const base = resolve(projectDir, "macros");
  if (!existsSync(base) || !lstatSync(base).isDirectory()) return [];
  const out: LocalMacroInfo[] = [];
  for (const name of readdirSync(base).sort()) {
    if (!CELL_NAME.test(name)) continue;
    const dir = join(base, name);
    if (!lstatSync(dir).isDirectory() || !existsSync(join(dir, "macro.json"))) continue;
    const exts = ["gds", "lef", "cdl", "lib"];
    const filesPresent = exts.every((e) => existsSync(join(dir, `${name}.${e}`)));
    try {
      const r = readMacroDir(projectDir, name);
      if (r) out.push({ cellName: name, dir, manifest: r.manifest, filesPresent: true, hashOk: r.hashOk, localContentHash: r.contentHash });
    } catch (e) {
      let manifest: MacroManifest | null = null;
      try {
        const m = JSON.parse(readFileSync(join(dir, "macro.json"), "utf8"));
        if (!macroManifestProblem(m) && m.cellName === name) manifest = m;
      } catch {}
      out.push({ cellName: name, dir, manifest, filesPresent, hashOk: false, localContentHash: null, problem: (e as Error).message });
    }
  }
  return out;
}

/** The text views of a macro a viewer may show: the manifest and whichever of these files the folder has. */
export interface MacroViews {
  manifest: MacroManifest;
  views: Partial<Record<"lef" | "cdl" | "lib" | "spef" | "sdf" | "xspice" | "verilog", string>>;
  /** `<cell>.gds` as base64, only when asked for with `includeGds` (and the folder has it). */
  gdsBase64?: string;
}

export interface ReadMacroViewsOptions {
  /** Also read `<cell>.gds` (as `gdsBase64`); off by default so listing a macro's views stays fast. */
  includeGds?: boolean;
}

/** The suffix of each text view after the cell name. */
export const MACRO_VIEW_FILES = { lef: ".lef", cdl: ".cdl", lib: ".lib", spef: ".spef", sdf: ".sdf", xspice: ".xspice.cir", verilog: ".v" } as const;

/** Reads `macros/<cell>/macro.json` and its text views; null when the project has no such macro. Mirrors `read_macro`. */
export function readMacroViews(projectDir: string, cellName: string, opts: ReadMacroViewsOptions = {}): MacroViews | null {
  const dir = macroDir(projectDir, cellName);
  const file = join(dir, "macro.json");
  if (!existsSync(file) || lstatSync(dir).isSymbolicLink()) return null;
  let manifest: MacroManifest;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`macros/${cellName}/macro.json is not valid JSON (${(e as Error).message}). Import or harden the macro again.`);
  }
  const problem = macroManifestProblem(manifest);
  if (problem) throw new Error(problem);
  if (manifest.cellName !== cellName) throw new Error(`macros/${cellName}/macro.json describes ${manifest.cellName}. Rename the folder to macros/${manifest.cellName}/, or import the macro again.`);
  const views: MacroViews["views"] = {};
  for (const [k, suffix] of Object.entries(MACRO_VIEW_FILES) as [keyof typeof MACRO_VIEW_FILES, string][]) {
    const p = join(dir, `${cellName}${suffix}`);
    if (existsSync(p) && lstatSync(p).isFile()) views[k] = readFileSync(p, "utf8");
  }
  if (opts.includeGds) {
    const g = join(dir, `${cellName}.gds`);
    if (existsSync(g) && lstatSync(g).isFile()) return { manifest, views, gdsBase64: readFileSync(g).toString("base64") };
  }
  return { manifest, views };
}

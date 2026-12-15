// xschem schematics into a project, shared by the CLI's import-xschem and the MCP server's
// import_xschem: the files read from disk (the symbols and included netlists they use found beside
// them or in the library folders), then imported with the package's standard cells.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { importXschem } from "../core/model/xschem.ts";
import type { Cell, Project } from "../core/model/types.ts";
import { readTechFile, type LoadedPdk } from "../core/pdk-node.ts";

/**
 * The .sch and .sym files of `paths` (files, or folders of them), keyed by their path from their
 * folder, with the symbols the schematics place that were not given (from the schematics' folders,
 * then each of `libs`) and the netlists an instance includes (`spice_sym_def`, beside the
 * schematics). `allowed` is asked before any file is read but the paths given themselves. Throws with what to do.
 */
export function readXschemFiles(paths: string[], libs: string[] = [], allowed: (path: string) => boolean = () => true): Record<string, string> {
  if (!paths.length) throw new Error("Name the .sch files to import, or a folder of them.");
  const files: Record<string, string> = {};
  const folders: string[] = [];
  for (const arg of paths) {
    const path = resolve(arg);
    if (!existsSync(path)) throw new Error(`There is no ${path}. Give .sch files or a folder of them.`);
    const isDir = statSync(path).isDirectory();
    // A folder's files are asked about too (a link in it may lead elsewhere).
    const list = isDir ? readdirSync(path).filter((n) => /\.(sch|sym)$/i.test(n)).map((n) => join(path, n)).filter((f) => existsSync(f) && statSync(f).isFile() && allowed(f)) : [path];
    folders.push(isDir ? path : dirname(path));
    for (const f of list) files[relative(folders[folders.length - 1], f).replace(/\\/g, "/")] = readFileSync(f, "utf8");
  }
  if (!Object.keys(files).some((f) => /\.sch$/i.test(f))) throw new Error("No .sch file among those given.");
  const schematics = () => Object.entries(files).filter(([f]) => /\.sch$/i.test(f)).map(([, t]) => t);
  const readable = (p: string) => existsSync(p) && statSync(p).isFile() && allowed(p);
  // The symbols the schematics use that were not given: from the schematics' folders, then each library folder.
  const given = new Set(Object.keys(files).map((f) => f.split("/").pop()!.toLowerCase()));
  for (const text of schematics()) {
    for (const m of text.matchAll(/^C \{([^}]+\.sym)\}/gm)) {
      const sym = m[1].trim();
      const base = sym.split("/").pop()!.toLowerCase();
      if (given.has(base)) continue;
      const found = [...folders, ...libs.map((d) => resolve(d))].map((d) => join(d, sym)).find(readable);
      if (found) {
        files[sym] = readFileSync(found, "utf8");
        given.add(base);
      }
    }
  }
  // A netlist an instance includes in place of its cell's schematic (`spice_sym_def`), from the schematics' folders.
  for (const text of schematics()) {
    for (const m of text.matchAll(/spice_sym_def\s*=\s*"[^"]*?\.include\s+(?:\[file\s+normalize\s+)?["']?([^\s\]"')]+)/gi)) {
      const inc = m[1].replace(/\\/g, "/");
      // Only beside the schematics: a schematic does not read any file on the computer.
      if (files[inc] !== undefined || isAbsolute(inc)) continue;
      const found = folders.map((d) => resolve(d, inc)).find(readable);
      if (found) files[inc] = readFileSync(found, "utf8");
    }
  }
  return files;
}

export interface XschemImportResult {
  project: Project;
  /** The cells added, in the project's form. */
  cells: Cell[];
  /** The standard cells imported as subcircuits (each library once). */
  libraries: string[];
  warnings: string[];
}

/** Imports `files` (from `readXschemFiles`, or given as text) into `project`. Throws, naming the cells, when the project already has one of them. */
export function importXschemInto(project: Project, pdk: LoadedPdk, files: Record<string, string>): XschemImportResult {
  if (!Object.keys(files).some((f) => /\.sch$/i.test(f))) throw new Error("No .sch file among those given.");
  const cfg = pdk.layout?.stdCells;
  const cdl = cfg ? readTechFile(pdk, cfg.cdl) : null;
  const res = importXschem(files, pdk, cdl ? { stdCellNetlist: new TextDecoder().decode(cdl), stdCellSource: cfg!.libraryName } : {});
  const clash = res.cells.filter((c) => project.cells.some((o) => o.name.toLowerCase() === c.name.toLowerCase()));
  if (clash.length) throw new Error(`The project already has ${clash.map((c) => `"${c.name}"`).join(", ")}. Rename the schematic, or import into another project.`);
  const libraries = [...(project.libraries ?? [])];
  const libId = new Map<string, string>();
  for (const lib of res.libraries) {
    const old = libraries.find((l) => l.name.toLowerCase() === lib.name.toLowerCase());
    if (old) libId.set(lib.id, old.id);
    else libraries.push(lib);
  }
  const cells = res.cells.map((c) => ({ ...c, parts: c.parts.map((p) => (p.kind === "extsubckt" && p.subcktId && libId.has(p.subcktId) ? { ...p, subcktId: libId.get(p.subcktId)! } : p)) }));
  return { project: { ...project, cells: [...project.cells, ...cells], ...(libraries.length ? { libraries } : {}) }, cells, libraries: res.libraries.map((l) => l.name), warnings: res.warnings };
}

// Node-only: `cli pdk check`. Reads a package (an installed id or a folder holding pdk.json),
// runs the pure checks of core/pdk-check.ts, and, when the package's data is installed, looks
// for every file it names, the standard cells in their LEF and each harness frame against its
// template. Missing data is a warning that says to run setup, never an error.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { emptyLayoutProblems, harnessFrameProblems } from "./harness.ts";
import type { Pdk } from "./pdk.ts";
import { checkPdk, pdkCheckReport, pdkFileReferences, pathKey, stdCellNames, type PdkCheckReport, type PdkFinding } from "./pdk-check.ts";
import { cacheRoot, listPdkIds, loadPdk, pdksDir, pluginPath, resourcesRoot, withSymbolFiles, type LoadedPdk } from "./pdk-node.ts";
import { symbolProblems } from "./model/pdk-symbol.ts";
import { PACKED_SUFFIX } from "./foundry-cells.ts";

export interface PdkPackageCheck extends PdkCheckReport {
  /** The pdk.json read. */
  file: string;
  /** Where the package's models and decks are installed, and whether they are. */
  dataDir?: string;
  installed: boolean;
}

const SETUP = "Run npm run setup.";

/** The pdk.json a target names: a folder holding one, the file itself, or an installed package's id. Null when none. */
export function pdkJsonOf(target: string): string | null {
  const path = resolve(target);
  if (existsSync(path) && statSync(path).isDirectory()) return existsSync(join(path, "pdk.json")) ? join(path, "pdk.json") : null;
  if (existsSync(path) && statSync(path).isFile()) return path;
  if (listPdkIds().includes(target)) return join(loadPdk(target).packageDir, "pdk.json");
  return null;
}

/** Where a package's data is installed: its own data/ folder, as `loadPdk` finds it for an installed package, else the setup cache's place for it. */
function dataDirOf(pdk: Pdk, file: string): string {
  // A plug-in's package that ships its models and decks keeps them in data/ beside its pdk.json.
  if (existsSync(join(dirname(file), "data"))) return join(dirname(file), "data");
  if (listPdkIds().includes(pdk.id)) {
    const loaded = loadPdk(pdk.id);
    if (resolve(loaded.packageDir, "pdk.json") === resolve(file)) return loaded.dataDir;
  }
  const res = resourcesRoot();
  return res && resolve(file).startsWith(resolve(pdksDir())) ? join(res, "pdk-data", pdk.id) : join(cacheRoot(), "pdks", pdk.id, pdk.version);
}

const present = (path: string) => existsSync(path) || existsSync(path + PACKED_SUFFIX);

/** Checks the package in `file`; throws only when the file cannot be read. */
export function checkPdkPackage(file: string): PdkPackageCheck {
  const text = readFileSync(file, "utf8");
  const pure = checkPdk(text);
  const findings: PdkFinding[] = [...pure.findings];
  let pdk: Pdk | null = null;
  try {
    pdk = JSON.parse(text) as Pdk;
  } catch {}
  if (!pdk || typeof pdk.id !== "string" || typeof pdk.version !== "string") return { ...pdkCheckReport(pure.id, findings), file, installed: false };
  // The symbols again with the package's symbols/ files read in, as the loaders read them.
  if (Array.isArray(pdk.devices) && existsSync(join(dirname(file), "symbols"))) {
    const isSymbolPath = (path: string) => /^symbols\./.test(path) || /^devices\[\d+\]\.symbol$/.test(path);
    const withFiles = withSymbolFiles(pdk, dirname(file));
    const devices = pdk.devices.filter((d) => d && typeof d.id === "string" && Array.isArray(d.pins));
    findings.splice(0, findings.length, ...findings.filter((x) => !isSymbolPath(x.path)), ...symbolProblems({ symbols: withFiles.symbols, devices }));
  }
  const dataDir = dataDirOf(pdk, file);
  const installed = existsSync(dataDir);
  if (!installed) {
    findings.push({ severity: "warning", path: "", message: `The package's models and decks are not installed (${dataDir}), so their files were not checked.`, fix: SETUP });
    return { ...pdkCheckReport(pure.id, findings), file, dataDir, installed };
  }
  const refs = (() => {
    try {
      return pdkFileReferences(pdk);
    } catch {
      return [];
    }
  })();
  const loaded = { ...pdk, packageDir: resolve(file, ".."), dataDir } as LoadedPdk;
  for (const r of refs) {
    if (r.base === "plugin") {
      const plugin = pdk.simulator.ngspice.plugins.find((p) => p.id === r.file);
      if (plugin && !existsSync(pluginPath(loaded, plugin))) findings.push({ severity: "warning", path: r.path, message: `The ${r.file} plug-in is not built for this computer.`, fix: SETUP });
      continue;
    }
    const where = join(dataDir, r.base, r.file);
    if (!present(where)) findings.push({ severity: "warning", path: r.path, message: `${r.base}/${r.file} is not installed.`, fix: `${SETUP} If it stays missing, correct the path or the package's sources.` });
  }
  // The standard cells the package names, in its cells' LEF.
  const lefFile = pdk.layout?.stdCells?.lef?.cells;
  if (typeof lefFile === "string" && existsSync(join(dataDir, "tech", lefFile))) {
    const macros = new Set([...readFileSync(join(dataDir, "tech", lefFile), "utf8").matchAll(/^\s*MACRO\s+(\S+)/gm)].map((m) => m[1]));
    for (const c of stdCellNames(pdk)) if (!macros.has(c.cell)) findings.push({ severity: "error", path: c.path, message: `${c.cell} is not a cell of ${lefFile}.`, fix: "Name a MACRO of the library's LEF." });
  }
  // Each harness frame against its template, as setup compares them.
  for (const [id, h] of Object.entries(pdk.layout?.harnesses ?? {})) {
    const tpl = join(dataDir, "tech", h?.source?.file ?? "");
    let problems: string[] = [];
    if (h?.source?.file && existsSync(tpl)) {
      try {
        problems = harnessFrameProblems(pdk, id, readFileSync(tpl, "utf8"));
      } catch (e) {
        problems = [(e as Error).message];
      }
    }
    for (const p of problems.slice(0, 10)) findings.push({ severity: "error", path: `layout.harnesses${pathKey(id)}`, message: p.endsWith(".") ? p : `${p}.`, fix: "Copy the frame from the template again." });
    if (problems.length > 10) findings.push({ severity: "error", path: `layout.harnesses${pathKey(id)}`, message: `${problems.length - 10} more differences from the template.`, fix: "Copy the frame from the template again." });
    // The frame against the shuttle's empty layout, as setup compares them.
    const empty = h?.emptyLayout?.file ? join(dataDir, "tech", h.emptyLayout.file) : "";
    if (!empty || !existsSync(empty)) continue;
    let differ: string[] = [];
    try {
      const raw = readFileSync(empty);
      differ = emptyLayoutProblems(pdk, id, new Uint8Array(raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw));
    } catch (e) {
      differ = [(e as Error).message];
    }
    for (const p of differ.slice(0, 10)) findings.push({ severity: "error", path: `layout.harnesses${pathKey(id)}.emptyLayout`, message: p.endsWith(".") ? p : `${p}.`, fix: "Copy the pins' reach and the extra pins from the empty layout again." });
    if (differ.length > 10) findings.push({ severity: "error", path: `layout.harnesses${pathKey(id)}.emptyLayout`, message: `${differ.length - 10} more differences from the empty layout.`, fix: "Copy the pins' reach and the extra pins from the empty layout again." });
  }
  return { ...pdkCheckReport(pure.id, findings), file, dataDir, installed };
}

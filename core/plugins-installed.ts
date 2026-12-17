// The plug-ins installed on this computer (Node), as the loaders read them: the PDK packages
// (core/pdk-node.ts), the tools (core/addons-node.ts `addonLaunch`), the symbols, the skills (the
// MCP server's resources) and the scripts (Layout → Run script). app/src-tauri/src/plugins.rs
// reads the same folders in the desktop app.
//
// `<plugins>` is LATCHWORKS_PLUGINS, else ~/.latchworks/plugins; each plug-in is `<plugins>/<id>/`
// with its manifest at the root. A plug-in is loaded whole or not at all: it is off (`enabled:
// false`, with why and what to do) when its manifest has an error, when it does not fit this
// Latchworks (`requires`, checked every time, so an app update that leaves it behind turns it
// off), or when a file it names is missing or does not read. Nothing of an off plug-in is used.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { safeEntryPath } from "./addons.ts";
import { appVersion } from "./app-version-node.ts";
import { validateCustomPdk } from "./pdk-migrate.ts";
import { INSTALL_RECORD, isPluginId, pluginFit, PLUGIN_MANIFEST, readManifest, type PluginContents, type PluginManifest } from "./plugins.ts";

/** Where plug-ins are installed: LATCHWORKS_PLUGINS, else ~/.latchworks/plugins. */
export function pluginsDir(): string {
  const forced = process.env.LATCHWORKS_PLUGINS;
  return forced ? resolve(forced) : join(homedir(), ".latchworks", "plugins");
}

export interface PluginToolFile {
  /** The tool's id (`tool` in its tool.json): `xyce`, `magic`, ... */
  id: string;
  file: string;
  dir: string;
  spec: { tool: string; version?: string; program?: string; wasm?: string; entry?: string; args?: string[]; env?: Record<string, string>; capabilities?: string[] };
}

/** What a plug-in's manifest names, found on disk. */
export interface PluginFiles {
  pdks: { id: string; file: string; dir: string; version: string }[];
  /** `pdk` null: the plug-in's own PDKs. */
  symbols: { pdk: string | null; dir: string }[];
  tools: PluginToolFile[];
  skills: { name: string; description: string; dir: string; file: string }[];
  scripts: { name: string; rel: string; file: string }[];
}

export interface LoadedPlugin {
  dir: string;
  manifest: PluginManifest | null;
  enabled: boolean;
  problem?: string;
  fix?: string;
  files: PluginFiles;
  /** The installer's record (marketplace, source), when it installed it. */
  record: { marketplace?: string; installedAt?: string; sha256?: string } | null;
}

const EMPTY: PluginFiles = { pdks: [], symbols: [], tools: [], skills: [], scripts: [] };

const isFile = (f: string) => {
  try {
    return statSync(f).isFile();
  } catch {
    return false;
  }
};
const isDir = (f: string) => {
  try {
    return statSync(f).isDirectory();
  } catch {
    return false;
  }
};

/** A path the manifest names, inside the plug-in's folder; null when it would leave it. */
export function insidePlugin(dir: string, rel: string): string | null {
  if (rel === "." || rel === "./") return resolve(dir);
  const safe = safeEntryPath(rel);
  if (safe === null) return null;
  const full = resolve(dir, ...safe.split("/"));
  const r = relative(resolve(dir), full);
  return r.startsWith("..") ? null : full;
}

const pdkMemo = new Map<string, { stamp: string; id: string | null; version: string; error: string | null }>();

/** A plug-in's pdk.json read and validated as the loaders read a custom package (remembered until the file changes). */
function readPdkFile(file: string): { id: string | null; version: string; error: string | null } {
  let stamp = "";
  try {
    const st = statSync(file);
    stamp = `${st.size}:${st.mtimeMs}`;
  } catch {
    return { id: null, version: "", error: "it is missing" };
  }
  const memo = pdkMemo.get(file);
  if (memo && memo.stamp === stamp) return memo;
  let out: { id: string | null; version: string; error: string | null };
  try {
    const checked = validateCustomPdk(readFileSync(file, "utf8"));
    out = checked.ok ? { id: checked.pdk.id, version: checked.pdk.version, error: null } : { id: null, version: "", error: checked.errors[0] ?? "it is not a PDK package" };
  } catch (e) {
    out = { id: null, version: "", error: (e as Error).message };
  }
  pdkMemo.set(file, { stamp, ...out });
  return out;
}

/** The skill's name and description from SKILL.md's front matter, else its folder's name. */
export function skillHeader(text: string, folder: string): { name: string; description: string } {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const field = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, "m").exec(fm)?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
  return { name: field("name") || folder, description: field("description") };
}

/**
 * Finds every file the manifest names in `dir`. `missing` lists what is not there or does not
 * read (each a short reason); a tool whose program the plug-in's archive brings is missing until
 * it is installed.
 */
export function resolvePluginFiles(dir: string, m: PluginManifest): { files: PluginFiles; missing: string[] } {
  const files: PluginFiles = { pdks: [], symbols: [], tools: [], skills: [], scripts: [] };
  const missing: string[] = [];
  const p = m.provides;
  for (const rel of p.pdks ?? []) {
    const f = insidePlugin(dir, rel);
    if (!f || !isFile(f)) {
      missing.push(`${rel} is missing`);
      continue;
    }
    const r = readPdkFile(f);
    if (!r.id) missing.push(`${rel} is not a valid PDK package (${r.error})`);
    else files.pdks.push({ id: r.id, file: f, dir: dirname(f), version: r.version });
  }
  for (const s of p.symbols ?? []) {
    const rel = typeof s === "string" ? s : s.path;
    const f = insidePlugin(dir, rel);
    if (!f || !isDir(f)) missing.push(`${rel} is missing`);
    else files.symbols.push({ pdk: typeof s === "string" ? null : s.pdk, dir: f });
  }
  for (const rel of p.tools ?? []) {
    const f = insidePlugin(dir, rel);
    if (!f || !isFile(f)) {
      missing.push(`${rel} is missing`);
      continue;
    }
    let spec: PluginToolFile["spec"];
    try {
      spec = JSON.parse(readFileSync(f, "utf8"));
    } catch {
      missing.push(`${rel} does not read as JSON`);
      continue;
    }
    if (!spec || typeof spec.tool !== "string" || !isPluginId(spec.tool)) {
      missing.push(`${rel} names no tool`);
      continue;
    }
    const prog = spec.program ?? spec.wasm;
    const full = typeof prog === "string" ? insidePlugin(dirname(f), prog) : null;
    if (!full || !isFile(full)) {
      missing.push(`${rel}'s program ${prog ?? "(none)"} is missing`);
      continue;
    }
    files.tools.push({ id: spec.tool, file: f, dir: dirname(f), spec });
  }
  for (const rel of p.skills ?? []) {
    const d = insidePlugin(dir, rel);
    const f = d ? join(d, "SKILL.md") : null;
    if (!f || !isFile(f)) {
      missing.push(`${rel} has no SKILL.md`);
      continue;
    }
    const h = skillHeader(readFileSync(f, "utf8"), basename(d!));
    files.skills.push({ ...h, dir: d!, file: f });
  }
  for (const rel of p.scripts ?? []) {
    if (rel.includes("*")) {
      const folder = rel.slice(0, rel.lastIndexOf("/") + 1);
      const pattern = rel.slice(folder.length);
      const d = folder ? insidePlugin(dir, folder) : resolve(dir);
      const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace("*", ".*")}$`, "i");
      const hits = d && isDir(d) ? readdirSync(d).filter((n) => re.test(n) && isFile(join(d, n))).sort() : [];
      if (!hits.length) missing.push(`${rel} matches no script`);
      for (const n of hits) files.scripts.push({ name: n.replace(/\.tcl$/i, ""), rel: `${folder}${n}`, file: join(d!, n) });
      continue;
    }
    const f = insidePlugin(dir, rel);
    if (!f || !isFile(f)) missing.push(`${rel} is missing`);
    else files.scripts.push({ name: basename(f).replace(/\.tcl$/i, ""), rel, file: f });
  }
  return { files, missing };
}

/** The plug-in in `dir`, read whole: off (with why) unless every part of it loads. */
export function loadPluginFolder(dir: string, here: { app: string } = { app: appVersion() }): LoadedPlugin {
  let record: LoadedPlugin["record"] = null;
  try {
    record = JSON.parse(readFileSync(join(dir, INSTALL_RECORD), "utf8"));
  } catch {}
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, PLUGIN_MANIFEST), "utf8"));
  } catch {
    return { dir, manifest: null, enabled: false, problem: `${PLUGIN_MANIFEST} is missing or does not read.`, fix: "Reinstall it, or remove it.", files: EMPTY, record };
  }
  const read = readManifest(raw);
  if (!read.ok) {
    const first = read.findings.find((f) => f.severity === "error")!;
    return { dir, manifest: null, enabled: false, problem: `Its manifest is invalid: ${first.message}`, fix: "Update the plug-in, or remove it.", files: EMPTY, record };
  }
  const m = read.manifest;
  const fit = pluginFit(m, here);
  if (fit) return { dir, manifest: m, enabled: false, problem: fit.reason, fix: fit.fix, files: EMPTY, record };
  const { files, missing } = resolvePluginFiles(dir, m);
  if (missing.length) return { dir, manifest: m, enabled: false, problem: `${missing[0][0].toUpperCase()}${missing[0].slice(1)}.`, fix: "Reinstall it, or remove it.", files: EMPTY, record };
  return { dir, manifest: m, enabled: true, files, record };
}

let memo: { key: string; list: LoadedPlugin[] } | null = null;

/** A cheap signature of the plug-ins folder: each plug-in's manifest and record times. */
function folderStamp(root: string, app: string): string {
  if (!isDir(root)) return `${root}|${app}|none`;
  const parts = [root, app];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    for (const f of [PLUGIN_MANIFEST, INSTALL_RECORD]) {
      try {
        const st = statSync(join(root, e.name, f));
        parts.push(`${e.name}/${f}:${st.size}:${st.mtimeMs}`);
      } catch {}
    }
  }
  return parts.join("|");
}

/** Every plug-in installed in `root` (not the bundled ones), each on or off. */
export function installedPlugins(root = pluginsDir(), here: { app: string } = { app: appVersion() }): LoadedPlugin[] {
  const key = folderStamp(root, here.app);
  if (memo && memo.key === key) return memo.list;
  const list: LoadedPlugin[] = [];
  if (isDir(root)) {
    for (const e of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || e.name.startsWith(".") || !isPluginId(e.name)) continue;
      const p = loadPluginFolder(join(root, e.name), here);
      // A folder whose manifest names another id is not that plug-in.
      if (p.manifest && p.manifest.id !== e.name) list.push({ ...p, enabled: false, problem: `Its folder is ${e.name} but its manifest's id is ${p.manifest.id}.`, fix: "Reinstall it, or remove it.", files: EMPTY });
      else list.push(p);
    }
  }
  memo = { key, list };
  return list;
}

export const enabledPlugins = (root?: string): LoadedPlugin[] => installedPlugins(root).filter((p) => p.enabled);

/** The PDK packages enabled plug-ins provide, by id (the first plug-in by id wins). */
export function pluginPdkPackages(root?: string): { id: string; file: string; dir: string; version: string; plugin: string }[] {
  const out = new Map<string, { id: string; file: string; dir: string; version: string; plugin: string }>();
  for (const p of enabledPlugins(root)) for (const k of p.files.pdks) if (!out.has(k.id)) out.set(k.id, { ...k, plugin: p.manifest!.id });
  return [...out.values()];
}

/** The symbols folders enabled plug-ins give a PDK: those naming it, and a plug-in's own for the PDKs it provides. */
export function pluginSymbolDirs(pdkId: string, root?: string): string[] {
  const out: string[] = [];
  for (const p of enabledPlugins(root)) {
    const own = p.files.pdks.some((k) => k.id === pdkId);
    for (const s of p.files.symbols) if (s.pdk === pdkId || (s.pdk === null && own)) out.push(s.dir);
  }
  return out;
}

/** The tool an enabled plug-in provides under `id` (`xyce`), or null. */
export function pluginTool(id: string, root?: string): (PluginToolFile & { plugin: string; version: string | null }) | null {
  for (const p of enabledPlugins(root)) {
    const t = p.files.tools.find((x) => x.id === id);
    if (t) return { ...t, plugin: p.manifest!.id, version: t.spec.version ?? null };
  }
  return null;
}

/** The skills enabled plug-ins provide (the MCP server lists them as resources). */
export function pluginSkills(root?: string): { plugin: string; name: string; description: string; file: string }[] {
  return enabledPlugins(root).flatMap((p) => p.files.skills.map((s) => ({ plugin: p.manifest!.id, name: s.name, description: s.description, file: s.file })));
}

/** The Tcl scripts enabled plug-ins provide (Layout → Run script). */
export function pluginScripts(root?: string): { plugin: string; pluginName: string; name: string; rel: string }[] {
  return enabledPlugins(root).flatMap((p) => p.files.scripts.map((s) => ({ plugin: p.manifest!.id, pluginName: p.manifest!.name, name: s.name, rel: s.rel })));
}

/** A script an enabled plug-in provides, read; null when there is no such script. */
export function readPluginScript(plugin: string, rel: string, root?: string): string | null {
  const p = enabledPlugins(root).find((x) => x.manifest?.id === plugin);
  const s = p?.files.scripts.find((x) => x.rel === rel);
  return s ? readFileSync(s.file, "utf8") : null;
}

/** What an installed plug-in brings, by id or name (`PluginContents`). */
export function contentsOf(f: PluginFiles): PluginContents {
  return { pdks: f.pdks.map((x) => x.id), tools: f.tools.map((x) => x.id), symbols: f.symbols.map((x) => x.pdk ?? "own"), skills: f.skills.map((x) => x.name), scripts: f.scripts.map((x) => x.rel) };
}

/** Whether a folder exists (for the callers that check a plug-in's data folder). */
export const folderExists = (d: string) => existsSync(d) && isDir(d);

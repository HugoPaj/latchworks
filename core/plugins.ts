// Plug-ins and marketplaces (docs/plugins.md, docs/ecosystem-plan.md B). Pure: the formats, their
// checks, whether a plug-in fits this Latchworks, and what the CLI, the backends and the Plug-ins
// dialog show. core/plugins-installed.ts finds what is installed (Node), core/plugins-node.ts
// installs (Node), app/src-tauri/src/plugins.rs reads installed plug-ins in the desktop app.
//
// A plug-in is a folder with `latchworks-plugin.json` at its root (`PluginManifest`): data of
// known kinds (PDK packages, device symbols, tool descriptions in the add-ons' tool.json form,
// agent skills, Tcl scripts), never code Latchworks runs; binaries come in `archives` pinned by
// SHA-256 and size, as add-ons do. A marketplace is a git repository (or a folder) with
// `marketplace.json` at its root: each plug-in's id, version, source and SHA-256.
//
// `api: 1` is the manifest, the PDK package format, the symbol format and the tool description;
// it changes only by docs/compatibility.md's policy.

import { addonPlatform, isPinnedSha256, safeEntryPath, type AddonArchiveTarget, type AddonPlatform } from "./addons.ts";
import { parseVersion, satisfiesVersion, versionRangeProblem } from "./version-pins.ts";

export const PLUGIN_FORMAT = "latchworks.plugin/0";
export const MARKETPLACE_FORMAT = "latchworks.marketplace/0";
/** The plug-in API this Latchworks reads (`requires.api`). */
export const PLUGIN_API_VERSION = 1;
export const PLUGIN_MANIFEST = "latchworks-plugin.json";
export const MARKETPLACE_FILE = "marketplace.json";
/** What the installer writes beside an installed plug-in's manifest (left out of its content hash). */
export const INSTALL_RECORD = ".latchworks-install.json";

/** The official marketplace, added by default; reviewed by the maintainers named in its CODEOWNERS. */
export const OFFICIAL_MARKETPLACE = { name: "latchworks", url: "https://github.com/HugoPaj/latchworks-plugins" } as const;

export const PLUGIN_KINDS = ["pdks", "symbols", "tools", "skills", "scripts"] as const;
export type PluginKind = (typeof PLUGIN_KINDS)[number];

/** Kinds the plan names that this API does not take yet, with why. */
export const LATER_KINDS: Record<string, string> = {
  pcells: "Foundry PCells are not a plug-in kind yet; they come with a later plug-in API.",
  simulators: "Simulator descriptions are not a plug-in kind: a simulator is added in code. Ship its program as a tool instead.",
};

const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const isPluginId = (s: unknown): s is string => typeof s === "string" && ID.test(s) && !s.includes("..");

export interface PluginArchive {
  url: string;
  sha256: string;
  size: number;
}

/** A symbols entry: a folder of `<name>.json` / `<name>.sym` files, for the plug-in's own PDKs or a named one. */
export type PluginSymbolsEntry = string | { pdk: string; path: string };

export interface PluginManifest {
  format: string;
  id: string;
  name: string;
  version: string;
  publisher: string;
  license: string;
  description?: string;
  homepage?: string;
  requires: { latchworks: string; api: number };
  provides: {
    /** Each a package's pdk.json. */
    pdks?: string[];
    symbols?: PluginSymbolsEntry[];
    /** Each a tool.json in the add-ons' form (core/addons.ts `AddonToolSpec`). */
    tools?: string[];
    /** Each a folder holding SKILL.md. */
    skills?: string[];
    /** Each a .tcl file, or `dir/*.tcl`. */
    scripts?: string[];
  };
  /** Binaries per platform (or `any`), unpacked into the plug-in's folder when it is installed. */
  archives?: Partial<Record<AddonArchiveTarget, PluginArchive>>;
}

/** Where a marketplace's plug-in comes from. */
export type PluginSource =
  | { git: string; commit: string; path?: string }
  | { url: string }
  /** A folder of the marketplace's own repository. */
  | { path: string };

export interface MarketplaceEntry {
  id: string;
  version: string;
  name?: string;
  description?: string;
  publisher?: string;
  license?: string;
  source: PluginSource;
  /** A git or folder source: the SHA-256 of its files (`pluginTreeDigestText`); an archive: of the archive. */
  sha256: string;
  size?: number;
  /** What it provides, by id (PDK ids, tool ids, skill and script names), for browsing and for "which plug-in has this PDK". */
  provides?: Partial<Record<PluginKind, string[]>>;
  requires?: { latchworks?: string; api?: number };
}

export interface MarketplaceIndex {
  format: string;
  name: string;
  description?: string;
  owner?: string;
  plugins: MarketplaceEntry[];
}

/** A check's finding: what, where (a JSON path, or a file), and what to do. */
export interface PluginFinding {
  severity: "error" | "warning";
  path: string;
  message: string;
  fix: string;
}

const err = (path: string, message: string, fix: string): PluginFinding => ({ severity: "error", path, message, fix });
const warn = (path: string, message: string, fix: string): PluginFinding => ({ severity: "warning", path, message, fix });
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

const TARGETS: AddonArchiveTarget[] = ["any", "linux-x64", "darwin-arm64", "darwin-x64", "win32-x64"];

function archiveFindings(raw: unknown, at: string): PluginFinding[] {
  const out: PluginFinding[] = [];
  if (!isObj(raw)) return [err(at, "archives is not an object of platforms.", `Give {"linux-x64": {"url", "sha256", "size"}, ...}.`)];
  for (const [k, a] of Object.entries(raw)) {
    const p = `${at}.${k}`;
    if (!TARGETS.includes(k as AddonArchiveTarget)) {
      out.push(err(p, `"${k}" is not a platform.`, `Use ${TARGETS.join(", ")}.`));
      continue;
    }
    if (!isObj(a)) {
      out.push(err(p, "The archive is not an object.", `Give {"url", "sha256", "size"}.`));
      continue;
    }
    if (!(typeof a.url === "string" && /^https:\/\/[^\s]+\.tar\.gz$/.test(a.url))) out.push(err(`${p}.url`, "The archive's url is not an https address of a .tar.gz.", "Publish the archive as a .tar.gz on an https address."));
    if (!isPinnedSha256(a.sha256)) out.push(err(`${p}.sha256`, "The archive's sha256 is not a SHA-256.", "Pin the archive's SHA-256 in lower-case hex."));
    if (!(typeof a.size === "number" && Number.isInteger(a.size) && a.size > 0)) out.push(err(`${p}.size`, "The archive's size is not a number of bytes.", "Give the archive's size in bytes."));
  }
  return out;
}

const relFile = (v: unknown, ext: RegExp): boolean => typeof v === "string" && safeEntryPath(v) !== null && ext.test(v);
const relDir = (v: unknown): boolean => typeof v === "string" && (safeEntryPath(v) !== null || v === "." || v === "./");

/** What is wrong with a manifest's form (files are checked by `plugin check`, core/plugin-check-node.ts). */
export function manifestFindings(raw: unknown): PluginFinding[] {
  if (!isObj(raw)) return [err("", `${PLUGIN_MANIFEST} is not a JSON object.`, "Write the manifest as docs/plugins.md shows.")];
  const out: PluginFinding[] = [];
  const m = raw;
  if (m.format !== PLUGIN_FORMAT) {
    const newer = typeof m.format === "string" && /^latchworks\.plugin\/(\d+)$/.test(m.format) && Number(m.format.split("/")[1]) > 0;
    out.push(err("format", newer ? `The manifest is ${m.format}, newer than this Latchworks reads.` : `format is ${JSON.stringify(m.format ?? null)}, not "${PLUGIN_FORMAT}".`, newer ? "Update Latchworks." : `Set "format": "${PLUGIN_FORMAT}".`));
  }
  if (!isPluginId(m.id)) out.push(err("id", `id ${JSON.stringify(m.id ?? null)} is not a plug-in id.`, "Use lower-case letters, digits, '.', '_' or '-', starting with a letter or digit."));
  for (const k of ["name", "version", "publisher", "license"] as const) if (!text(m[k])) out.push(err(k, `The manifest has no ${k}.`, `Give "${k}".`));
  if (text(m.version) && !parseVersion(m.version)) out.push(warn("version", `version "${m.version}" does not start with a number, so updates cannot tell which is newer.`, "Use a version such as 1.2.0 or 2026.12.1."));
  if (m.homepage !== undefined && !(typeof m.homepage === "string" && /^https?:\/\//.test(m.homepage))) out.push(warn("homepage", "homepage is not a web address.", "Give an https address, or leave it out."));
  if (!isObj(m.requires)) out.push(err("requires", "The manifest has no requires.", `Give "requires": {"latchworks": ">=0.3.24", "api": ${PLUGIN_API_VERSION}}.`));
  else {
    const r = m.requires;
    if (typeof r.latchworks !== "string" || versionRangeProblem(r.latchworks)) out.push(err("requires.latchworks", `requires.latchworks is not a version range${typeof r.latchworks === "string" ? `: ${versionRangeProblem(r.latchworks)}` : ""}.`, "Give the Latchworks versions it works with, such as >=0.3.24."));
    if (!(typeof r.api === "number" && Number.isInteger(r.api) && r.api >= 1)) out.push(err("requires.api", "requires.api is not an API version.", `Give "api": ${PLUGIN_API_VERSION}.`));
  }
  if (!isObj(m.provides) || !Object.keys(m.provides).length) out.push(err("provides", "The manifest provides nothing.", `Name what it provides: ${PLUGIN_KINDS.join(", ")}.`));
  else {
    for (const [kind, list] of Object.entries(m.provides)) {
      const at = `provides.${kind}`;
      if (LATER_KINDS[kind]) {
        out.push(err(at, LATER_KINDS[kind], `Remove "${kind}" from provides.`));
        continue;
      }
      if (!(PLUGIN_KINDS as readonly string[]).includes(kind)) {
        out.push(err(at, `"${kind}" is not a plug-in kind.`, `Use ${PLUGIN_KINDS.join(", ")}.`));
        continue;
      }
      if (!Array.isArray(list) || !list.length) {
        out.push(err(at, `provides.${kind} is not a list of paths.`, `Give a list, such as ["${kind === "pdks" ? "pdk.json" : kind === "tools" ? "tool/tool.json" : kind === "scripts" ? "scripts/*.tcl" : `${kind}/`}"].`));
        continue;
      }
      list.forEach((v, i) => {
        const p = `${at}[${i}]`;
        if (kind === "pdks" && !relFile(v, /(^|\/)[^/]+\.json$/)) out.push(err(p, "Not a pdk.json inside the plug-in's folder.", "Name the package's pdk.json by its path in the plug-in, such as pdk/pdk.json."));
        if (kind === "tools" && !relFile(v, /(^|\/)tool\.json$/)) out.push(err(p, "Not a tool.json inside the plug-in's folder.", "Name the tool's tool.json by its path in the plug-in."));
        if (kind === "skills" && !relDir(v)) out.push(err(p, "Not a folder inside the plug-in's folder.", "Name the skill's folder (it holds SKILL.md)."));
        if (kind === "scripts" && !(typeof v === "string" && safeEntryPath(v) !== null && /\.tcl$/i.test(v) && !/\*.*\//.test(v) && (v.match(/\*/g) ?? []).length <= 1)) out.push(err(p, "Not a .tcl file (or dir/*.tcl) inside the plug-in's folder.", "Name each script, or a folder's scripts as scripts/*.tcl."));
        if (kind === "symbols") {
          const ok = relDir(v) || (isObj(v) && typeof v.pdk === "string" && ID.test(v.pdk) && relDir(v.path));
          if (!ok) out.push(err(p, "Not a symbols folder.", `Give a folder ("symbols/") for the plug-in's own PDKs, or {"pdk": "<id>", "path": "symbols/"} for an installed one.`));
        }
      });
    }
  }
  if (m.archives !== undefined) out.push(...archiveFindings(m.archives, "archives"));
  return out;
}

/** The manifest, when its form has no error. */
export function readManifest(raw: unknown): { ok: true; manifest: PluginManifest } | { ok: false; findings: PluginFinding[] } {
  const findings = manifestFindings(raw);
  return findings.some((f) => f.severity === "error") ? { ok: false, findings } : { ok: true, manifest: raw as PluginManifest };
}

/** Why a plug-in does not fit this Latchworks (its version and API), or null. "dev" (a checkout without a version) fits any. */
export function pluginFit(m: Pick<PluginManifest, "name" | "requires">, here: { app: string; api?: number }): { reason: string; fix: string } | null {
  const api = here.api ?? PLUGIN_API_VERSION;
  if (m.requires.api > api) return { reason: `${m.name} needs plug-in API ${m.requires.api}; this Latchworks reads API ${api}.`, fix: "Update Latchworks." };
  if (m.requires.api < api) return { reason: `${m.name} is written for plug-in API ${m.requires.api}, which this Latchworks no longer reads.`, fix: "Update the plug-in." };
  if (here.app !== "dev" && !satisfiesVersion(here.app, m.requires.latchworks)) {
    // Older when a comparison it fails names a version above this one (>=0.5 on 0.4).
    const v = parseVersion(here.app) ?? [0, 0, 0];
    const above = (b: number[]) => b[0] - v[0] || b[1] - v[1] || b[2] - v[2];
    const older = m.requires.latchworks.trim().split(/\s+/).some((p) => !satisfiesVersion(here.app, p) && above(parseVersion(p.replace(/^[^\d]*/, "")) ?? [0, 0, 0]) > 0);
    return { reason: `${m.name} needs Latchworks ${m.requires.latchworks}; this is ${here.app}.`, fix: older ? "Update Latchworks." : "Update the plug-in, or remove it." };
  }
  return null;
}

/** The archive a plug-in installs on a platform: `any` first, else the platform's. */
export function pluginArchiveFor(m: Pick<PluginManifest, "archives">, platform: AddonPlatform | null): { target: AddonArchiveTarget; archive: PluginArchive } | null {
  if (m.archives?.any) return { target: "any", archive: m.archives.any };
  const a = platform ? m.archives?.[platform] : undefined;
  return a && platform ? { target: platform, archive: a } : null;
}

export { addonPlatform as pluginPlatform };

function sourceFindings(s: unknown, at: string): PluginFinding[] {
  if (!isObj(s)) return [err(at, "source is not an object.", `Give {"git", "commit"}, {"url"} or {"path"}.`)];
  if ("git" in s) {
    const out: PluginFinding[] = [];
    if (!(typeof s.git === "string" && /^(https:\/\/|ssh:\/\/|git@|file:\/\/)\S+$/.test(s.git))) out.push(err(`${at}.git`, "source.git is not a git address.", "Give the repository's https (or ssh, file) address."));
    if (!(typeof s.commit === "string" && /^[0-9a-f]{40}$/.test(s.commit))) out.push(err(`${at}.commit`, "source.commit is not a full commit hash.", "Pin the plug-in at a commit: its 40-character hash."));
    if (s.path !== undefined && !relDir(s.path)) out.push(err(`${at}.path`, "source.path is not a folder inside the repository.", "Give the plug-in's folder in the repository, or leave it out."));
    return out;
  }
  if ("url" in s) return typeof s.url === "string" && /^https:\/\/\S+\.tar\.gz$/.test(s.url) ? [] : [err(`${at}.url`, "source.url is not an https address of a .tar.gz.", "Publish the plug-in as a .tar.gz on an https address.")];
  if ("path" in s) return relDir(s.path) ? [] : [err(`${at}.path`, "source.path is not a folder of the marketplace.", "Give the plug-in's folder in the marketplace's repository.")];
  return [err(at, "source has none of git, url or path.", `Give {"git", "commit"}, {"url"} or {"path"}.`)];
}

/** What is wrong with a marketplace.json. */
export function marketplaceFindings(raw: unknown): PluginFinding[] {
  if (!isObj(raw)) return [err("", `${MARKETPLACE_FILE} is not a JSON object.`, "Write it as docs/plugins.md shows.")];
  const out: PluginFinding[] = [];
  if (raw.format !== MARKETPLACE_FORMAT) out.push(err("format", `format is ${JSON.stringify(raw.format ?? null)}, not "${MARKETPLACE_FORMAT}".`, `Set "format": "${MARKETPLACE_FORMAT}".`));
  if (!isPluginId(raw.name)) out.push(err("name", `name ${JSON.stringify(raw.name ?? null)} is not a marketplace name.`, "Use lower-case letters, digits, '.', '_' or '-'."));
  if (!Array.isArray(raw.plugins)) return [...out, err("plugins", "plugins is not a list.", "List the plug-ins.")];
  const seen = new Set<string>();
  raw.plugins.forEach((e, i) => {
    const at = `plugins[${i}]`;
    if (!isObj(e)) {
      out.push(err(at, "Not an object.", "Give id, version, source and sha256."));
      return;
    }
    if (!isPluginId(e.id)) out.push(err(`${at}.id`, `id ${JSON.stringify(e.id ?? null)} is not a plug-in id.`, "Use the plug-in's manifest id."));
    else if (seen.has(e.id)) out.push(err(`${at}.id`, `${e.id} is listed twice.`, "Keep one entry per plug-in."));
    else seen.add(e.id);
    if (!text(e.version)) out.push(err(`${at}.version`, "No version.", "Give the manifest's version."));
    out.push(...sourceFindings(e.source, `${at}.source`));
    if (!isPinnedSha256(e.sha256)) out.push(err(`${at}.sha256`, "sha256 is not a SHA-256.", "Pin it: plugin check prints a folder's hash."));
    if (e.size !== undefined && !(typeof e.size === "number" && e.size > 0)) out.push(err(`${at}.size`, "size is not a number of bytes.", "Give the archive's size, or leave it out."));
    if (e.provides !== undefined && !(isObj(e.provides) && Object.entries(e.provides).every(([k, v]) => (PLUGIN_KINDS as readonly string[]).includes(k) && Array.isArray(v) && v.every((x) => typeof x === "string")))) out.push(err(`${at}.provides`, "provides is not a list of ids per kind.", `Give {"pdks": ["<pdk id>"], ...}.`));
  });
  return out;
}

export function readMarketplace(raw: unknown): { ok: true; index: MarketplaceIndex } | { ok: false; findings: PluginFinding[] } {
  const findings = marketplaceFindings(raw).filter((f) => f.severity === "error");
  return findings.length ? { ok: false, findings } : { ok: true, index: raw as unknown as MarketplaceIndex };
}

/** Files a plug-in's content hash leaves out: the git folder and the installer's record. */
export const isHashExcluded = (path: string): boolean => path === INSTALL_RECORD || path === ".git" || path.startsWith(".git/");

/**
 * The text a plug-in folder's SHA-256 is taken of: one `<sha256>  <path>` line per file (forward
 * slashes, sorted by their bytes), as `sha256sum` prints it, every file but the git folder and
 * the installer's record. A marketplace pins it for a git or folder source.
 */
export function pluginTreeDigestText(files: { path: string; sha256: string }[]): string {
  const rows = files.map((f) => ({ path: f.path.replace(/\\/g, "/"), sha256: f.sha256.toLowerCase() })).filter((f) => !isHashExcluded(f.path));
  const enc = new TextEncoder();
  const cmpBytes = (a: string, b: string) => {
    const x = enc.encode(a), y = enc.encode(b);
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
    return x.length - y.length;
  };
  rows.sort((a, b) => cmpBytes(a.path, b.path));
  return rows.map((r) => `${r.sha256}  ${r.path}\n`).join("");
}

/** Whether `b` is a newer version than `a` (by numbers when both have them, else when they differ). */
export function isNewerVersion(a: string, b: string): boolean {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return a.trim() !== b.trim();
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] > x[i];
  // Equal numbers: a suffix (2026.11.20-4 after 2026.11.20-3) decides.
  return b.localeCompare(a, undefined, { numeric: true }) > 0;
}

// ---------- state, as the CLI, the backends and the dialog show it ----------

/** What an installed plug-in brings, by id or name. */
export interface PluginContents {
  pdks: string[];
  tools: string[];
  symbols: string[];
  skills: string[];
  scripts: string[];
}

export interface InstalledPlugin {
  id: string;
  name: string;
  version: string;
  publisher: string;
  license: string;
  description?: string;
  homepage?: string;
  dir: string;
  /** Ships with Latchworks (the bundled PDKs, the sign-off tools): cannot be removed. */
  bundled: boolean;
  /** The marketplace it was installed from. */
  marketplace: string | null;
  /** Loaded: it fits this Latchworks and every file it names is there. */
  enabled: boolean;
  /** Why it is off, and what to do. */
  problem?: string;
  fix?: string;
  provides: PluginContents;
  /** An installed plug-in that replaces a bundled one of the same id. */
  replaces?: boolean;
}

export interface MarketplaceRow extends MarketplaceEntry {
  installedVersion: string | null;
  update: boolean;
}

export interface MarketplaceStatus {
  name: string;
  url: string;
  official: boolean;
  description?: string;
  /** When the copy shown was read (ISO). */
  readAt?: string;
  /** Why it could not be read (the cached copy, if any, is shown). */
  problem?: string;
  fix?: string;
  plugins: MarketplaceRow[];
}

export interface PluginsReport {
  api: number;
  app: string;
  dir: string;
  installed: InstalledPlugin[];
  marketplaces: MarketplaceStatus[];
}

export interface PluginResult {
  ok: boolean;
  message: string;
  fix?: string;
  plugin?: InstalledPlugin;
  /** A marketplace that is not the official one was added: shown with the message. */
  unreviewed?: boolean;
}

/** The marketplace plug-in that provides a PDK, preferring the official marketplace. */
export function pluginForPdk(marketplaces: { name: string; official: boolean; plugins: MarketplaceEntry[] }[], pdkId: string): { marketplace: string; plugin: MarketplaceEntry } | null {
  const order = [...marketplaces].sort((a, b) => Number(b.official) - Number(a.official));
  for (const m of order) {
    const hit = m.plugins.find((p) => p.provides?.pdks?.includes(pdkId)) ?? m.plugins.find((p) => p.id === pdkId && !p.provides);
    if (hit) return { marketplace: m.name, plugin: hit };
  }
  return null;
}

/** What to say when a project's PDK is not installed: the plug-in to install, else how to find one. */
export function missingPdkMessage(pdkId: string, marketplaces: { name: string; official: boolean; plugins: MarketplaceEntry[] }[], installed: Pick<InstalledPlugin, "id" | "name" | "enabled" | "problem" | "provides">[] = []): { message: string; fix: string; plugin: string | null } {
  const off = installed.find((p) => !p.enabled && (p.provides.pdks.includes(pdkId) || p.id === pdkId));
  if (off) return { message: `This project needs the PDK "${pdkId}"; the plug-in ${off.name} is off. ${off.problem ?? ""}`.trim(), fix: "Update or reinstall it in Plug-ins.", plugin: off.id };
  const hit = pluginForPdk(marketplaces, pdkId);
  if (hit) return { message: `This project needs the PDK "${pdkId}", from the plug-in "${hit.plugin.name ?? hit.plugin.id}".`, fix: `Install ${hit.plugin.id} in Plug-ins.`, plugin: hit.plugin.id };
  return { message: `This project needs the PDK "${pdkId}", which no installed plug-in provides.`, fix: "Add the marketplace that has it in Plug-ins, then install it.", plugin: null };
}

/** One line per installed plug-in for the CLI. */
export function formatInstalledPlugin(p: InstalledPlugin): string {
  const what = Object.entries(p.provides).filter(([, v]) => v.length).map(([k, v]) => `${k} ${v.join(", ")}`).join("; ");
  const state = !p.enabled ? `off: ${p.problem ?? ""} ${p.fix ?? ""}`.trim() : p.bundled ? "bundled" : `from ${p.marketplace ?? "a folder"}${p.replaces ? ", replaces the bundled one" : ""}`;
  return `${p.id.padEnd(14)} ${p.version.padEnd(14)} ${state}${what ? `\n${" ".repeat(16)}${what}` : ""}`;
}

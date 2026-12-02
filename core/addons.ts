// On-demand add-ons: large programs Latchworks offers but does not ship in every installer
// (openEMS, Xyce). The catalog is core/addons.json, read by the CLI, the dev backend and the
// desktop app (app/src-tauri/src/addons.rs) alike: per add-on its name, version, what it does,
// its licence and one archive per platform, each pinned by SHA-256 and size. An archive whose
// hash is null is not published yet, and nothing installs it.
//
// An installed add-on is `<addons>/<id>/` holding a `tool.json` like the sign-off tools'
// (core/signoff-tools.ts): { "tool", "version", "program", "args", "env", "capabilities" }.
// `<addons>` is LATCHWORKS_ADDONS, else `<cache>/addons` (LATCHWORKS_CACHE, else ~/.cache/latchworks).
// Programs are found as LATCHWORKS_<TOOL>, else the add-on, else what ships with the app, else PATH.
//
// Pure: the catalog, the checks on an archive and its entries. core/addons-node.ts installs.

import CATALOG from "./addons.json" with { type: "json" };

export type AddonPlatform = "linux-x64" | "darwin-arm64" | "darwin-x64" | "win32-x64";

export interface AddonArchive {
  file: string;
  /** Lower-case hex SHA-256 of the archive; null while it is not published. */
  sha256: string | null;
  size: number | null;
}

export interface Addon {
  id: string;
  name: string;
  description: string;
  version: string;
  capabilities: string[];
  license: string;
  homepage: string;
  /** The program's usual name on PATH. */
  program: string;
  /** The variable that names the user's own copy. */
  env: string;
  archives: Partial<Record<AddonPlatform, AddonArchive>>;
}

export interface AddonCatalog {
  release: string;
  baseUrl: string;
  addons: Addon[];
}

export const ADDON_CATALOG = CATALOG as AddonCatalog;
export const ADDONS_RELEASE = ADDON_CATALOG.release;
export const ADDONS: Addon[] = ADDON_CATALOG.addons;

export const addonById = (id: string): Addon | undefined => ADDONS.find((a) => a.id === id);

/** `process.platform`-`process.arch` as the catalog names it. */
export function addonPlatform(platform: string, arch: string): AddonPlatform | null {
  const key = `${platform}-${arch}`;
  return key === "linux-x64" || key === "darwin-arm64" || key === "darwin-x64" || key === "win32-x64" ? key : null;
}

/** A real pin: 64 hex digits, not a run of one digit (a placeholder). */
export function isPinnedSha256(s: unknown): s is string {
  return typeof s === "string" && /^[0-9a-f]{64}$/.test(s) && !/^(.)\1{63}$/.test(s);
}

export type AddonSource =
  | { ok: true; addon: Addon; platform: AddonPlatform; url: string; sha256: string; size: number | null; file: string }
  | { ok: false; addon?: Addon; reason: string; fix: string };

/** Where an add-on comes from on a platform, or why it cannot be installed there. */
export function addonSource(id: string, platform: AddonPlatform | null, catalog: AddonCatalog = ADDON_CATALOG): AddonSource {
  const addon = catalog.addons.find((a) => a.id === id);
  if (!addon) return { ok: false, reason: `There is no add-on "${id}".`, fix: `Choose one of ${catalog.addons.map((a) => a.id).join(", ")} (\`latchworks addons list\`).` };
  const own = `or set ${addon.env} to your own ${addon.name} (${addon.homepage}) or put \`${addon.program}\` on PATH`;
  if (!platform) return { ok: false, addon, reason: `${addon.name} is not offered as an add-on for this computer.`, fix: `Install ${addon.name} yourself (${addon.homepage}) and set ${addon.env} to the program, or put \`${addon.program}\` on PATH.` };
  const a = addon.archives[platform];
  if (!a) return { ok: false, addon, reason: `The ${addon.name} add-on is not built for ${platform}.`, fix: `Install ${addon.name} yourself (${addon.homepage}) and set ${addon.env} to the program, or put \`${addon.program}\` on PATH.` };
  if (a.sha256 === null) return { ok: false, addon, reason: `The ${addon.name} add-on for ${platform} is not published yet (${catalog.release} has no pinned archive).`, fix: `Wait for a Latchworks update that pins it, ${own}.` };
  if (!isPinnedSha256(a.sha256)) return { ok: false, addon, reason: `The ${addon.name} add-on's pinned hash for ${platform} is not a SHA-256 ("${a.sha256}"), so it is refused.`, fix: `Update Latchworks, ${own}.` };
  if (!/^[A-Za-z0-9._-]+$/.test(a.file)) return { ok: false, addon, reason: `The ${addon.name} add-on's archive name "${a.file}" is not a plain file name.`, fix: `Update Latchworks, ${own}.` };
  return { ok: true, addon, platform, url: `${catalog.baseUrl}/${a.file}`, sha256: a.sha256, size: a.size, file: a.file };
}

/** Whether a downloaded archive is the pinned one; the message says what to do when it is not. */
export function checkAddonArchive(addon: Addon, expected: { sha256: string; size: number | null }, actual: { sha256: string; size: number }): { ok: true } | { ok: false; reason: string; fix: string } {
  if (expected.size !== null && actual.size !== expected.size) return { ok: false, reason: `The ${addon.name} archive is ${actual.size} bytes, not the ${expected.size} pinned: the download was cut short or replaced.`, fix: "Nothing was installed. Try again; if it fails again, the release was changed and needs a Latchworks update." };
  if (actual.sha256.toLowerCase() !== expected.sha256.toLowerCase()) return { ok: false, reason: `The ${addon.name} archive's SHA-256 is ${actual.sha256}, not the pinned ${expected.sha256}.`, fix: "Nothing was installed. Try again; if it fails again, do not install it from elsewhere: the release was changed and needs a Latchworks update." };
  return { ok: true };
}

/**
 * The relative path an archive entry unpacks to, with forward slashes, or null when it would
 * leave the add-on's folder (absolute, a drive, `..`, a NUL) or names nothing.
 */
export function safeEntryPath(name: string): string | null {
  if (!name || name.includes("\0")) return null;
  const s = name.replace(/\\/g, "/");
  if (s.startsWith("/") || /^[A-Za-z]:/.test(s)) return null;
  const parts: string[] = [];
  for (const p of s.split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") return null;
    parts.push(p);
  }
  return parts.length ? parts.join("/") : null;
}

/** A symbolic link is kept only when its target stays inside the add-on's folder. */
export function safeLinkTarget(entry: string, target: string): boolean {
  if (!target || target.includes("\0") || target.startsWith("/") || /^[A-Za-z]:/.test(target) || target.includes("\\")) return false;
  const parts = entry.split("/").slice(0, -1);
  for (const p of target.split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") {
      if (!parts.length) return false;
      parts.pop();
    } else parts.push(p);
  }
  return true;
}

export interface AddonToolSpec {
  tool: string;
  version: string;
  program: string;
  args?: string[];
  env?: Record<string, string>;
  capabilities?: string[];
}

/** What is wrong with an unpacked add-on's tool.json, or null. */
export function addonToolSpecProblem(addon: Addon, spec: unknown): string | null {
  const s = spec as Partial<AddonToolSpec> | null;
  if (!s || typeof s !== "object") return `The ${addon.name} add-on has no readable tool.json.`;
  if (s.tool !== addon.id) return `The ${addon.name} add-on's tool.json is for "${String(s.tool)}", not "${addon.id}".`;
  if (typeof s.program !== "string" || safeEntryPath(s.program) === null) return `The ${addon.name} add-on's tool.json names no program inside its folder.`;
  if (s.args !== undefined && !(Array.isArray(s.args) && s.args.every((a) => typeof a === "string"))) return `The ${addon.name} add-on's tool.json has arguments that are not strings.`;
  return null;
}

/** An add-on's state on this computer, as the CLI, the backends and the Add-ons dialog show it. */
export interface AddonStatus {
  id: string;
  name: string;
  description: string;
  version: string;
  license: string;
  homepage: string;
  capabilities: string[];
  platform: AddonPlatform | null;
  /** The archive for this computer is published and pinned. */
  available: boolean;
  /** Download size in bytes, when pinned. */
  size: number | null;
  installed: boolean;
  installedVersion: string | null;
  /** The add-on's folder (installed or not). */
  path: string;
  /** The program Latchworks would run for it, and where that came from. */
  program: string | null;
  source: "env" | "addon" | "bundled" | "path" | null;
  /** Why it cannot be installed, and what to do. */
  problem?: string;
  fix?: string;
}

/** Every add-on's state here (the CLI's `addons list --json`, the backends' `addonsStatus`). */
export interface AddonsReport {
  release: string;
  dir: string | null;
  addons: AddonStatus[];
}

/** What an install or a removal did, and what to do when it failed. */
export interface AddonResult {
  ok: boolean;
  message: string;
  fix?: string;
  status?: AddonStatus;
}

export function formatBytes(n: number | null): string {
  if (n === null) return "size unknown";
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

/** One line per add-on for the CLI. */
export function formatAddonStatus(s: AddonStatus): string {
  const state = s.installed ? `installed ${s.installedVersion ?? s.version}` : s.available ? `not installed (${formatBytes(s.size)})` : "not available";
  const using = s.program ? `; uses ${s.program} (${s.source === "env" ? s.name + " variable" : s.source === "addon" ? "the add-on" : s.source === "bundled" ? "bundled" : "PATH"})` : "";
  return `${s.id.padEnd(8)} ${s.name} ${s.version}: ${state}${using}${s.problem && !s.installed ? `\n         ${s.problem} ${s.fix ?? ""}` : ""}`;
}

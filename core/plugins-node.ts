// Installs, updates and removes plug-ins, and keeps the marketplaces (Node: the CLI, the dev
// backend, the MCP server; the desktop app runs the bundled CLI for these, app/src-tauri/src/plugins.rs).
//
// A marketplace is a git repository (fetched with git, or for GitHub without git as the archive
// GitHub serves) or a local folder, with marketplace.json at its root. `<plugins>/marketplaces.json`
// lists the ones added (the official one by default); `<plugins>/.marketplaces/<name>/` keeps the
// last copy read, so the plug-in a missing PDK needs can be named offline.
//
// Install, as for add-ons (core/addons-node.ts): the plug-in's source is fetched into a staging
// folder beside the plug-ins (a git repository at the pinned commit, an archive, or a folder of
// the marketplace), refused unless its SHA-256 matches the marketplace's pin (the files' hash for
// git and folders, the archive's for archives), its manifest read and checked against this
// Latchworks (`requires`), its archive for this computer (pinned by SHA-256 and size in the
// manifest) unpacked into it with no entry or link leaving it, every file checked as
// `plugin check` does, and only then moved into place with a rename; a previous copy is put back
// if that fails. Nothing half-installed is ever left where Latchworks looks.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { addonPlatform, type AddonPlatform } from "./addons.ts";
import { hashCopy, untarSafe } from "./addons-node.ts";
import { appVersion } from "./app-version-node.ts";
import { checkPlugin, listFiles, pluginTreeSha256 } from "./plugin-check-node.ts";
export { pluginTreeSha256 };
import { pdksDir } from "./pdk-node.ts";
import { contentsOf, installedPlugins, insidePlugin, loadPluginFolder, pluginsDir, type LoadedPlugin } from "./plugins-installed.ts";
import { INSTALL_RECORD, isNewerVersion, isPluginId, MARKETPLACE_FILE, missingPdkMessage, OFFICIAL_MARKETPLACE, PLUGIN_API_VERSION, PLUGIN_MANIFEST, pluginArchiveFor, pluginFit, readManifest, readMarketplace, type InstalledPlugin, type MarketplaceEntry, type MarketplaceIndex, type MarketplaceStatus, type PluginResult, type PluginsReport } from "./plugins.ts";
import { signoffToolsDir, SIGNOFF_TOOLS_RELEASE } from "./signoff-tools.ts";

export interface MarketplaceConfig {
  name: string;
  /** A git address, or a local folder's absolute path. */
  url: string;
  official?: boolean;
  addedAt?: string;
}

const CONFIG = "marketplaces.json";
const CACHE = ".marketplaces";
const READ_AT = ".latchworks-read-at";

type Fetch = typeof fetch;
export interface PluginOptions {
  root?: string;
  platform?: AddonPlatform | null;
  /** This Latchworks's version (default `appVersion()`). */
  app?: string;
  fetch?: Fetch;
  /** Read the marketplaces again before answering (default true). */
  refresh?: boolean;
}

const here = (o: PluginOptions) => ({ root: o.root ?? pluginsDir(), platform: o.platform === undefined ? addonPlatform(process.platform, process.arch) : o.platform, app: o.app ?? appVersion(), fetch: o.fetch ?? fetch });
const normUrl = (u: string) => u.trim().replace(/\/+$/, "").replace(/\.git$/, "").toLowerCase();
export const isOfficialUrl = (u: string) => normUrl(u) === normUrl(OFFICIAL_MARKETPLACE.url);

// ---------- marketplaces ----------

/** The marketplaces added here; the official one when none was ever written. */
export function marketplaceConfigs(root = pluginsDir()): MarketplaceConfig[] {
  try {
    const raw = JSON.parse(readFileSync(join(root, CONFIG), "utf8")) as { marketplaces?: MarketplaceConfig[] };
    const list = (raw.marketplaces ?? []).filter((m) => m && isPluginId(m.name) && typeof m.url === "string");
    return list.map((m) => ({ ...m, official: isOfficialUrl(m.url) }));
  } catch {
    return [{ name: OFFICIAL_MARKETPLACE.name, url: OFFICIAL_MARKETPLACE.url, official: true }];
  }
}

function saveConfigs(root: string, list: MarketplaceConfig[]) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, CONFIG), JSON.stringify({ marketplaces: list.map(({ official: _o, ...m }) => m) }, null, 2) + "\n");
}

/** A local folder (not a git address). */
const isLocalFolder = (u: string) => !/^(https?:|ssh:|git@|file:)/.test(u) && existsSync(u) && statSync(u).isDirectory();
const githubRepo = (u: string) => /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(u.trim());

let gitChecked: boolean | null = null;
function hasGit(): boolean {
  if (gitChecked === null) gitChecked = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
  return gitChecked;
}

function git(args: string[], cwd?: string): { ok: boolean; err: string } {
  const r = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "-c", "advice.detachedHead=false", ...args], { cwd, encoding: "utf8", timeout: 300_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return { ok: r.status === 0, err: (r.stderr || r.error?.message || "").trim().split("\n").slice(-2).join(" ") };
}

const NO_GIT = { reason: "Git is needed to fetch from this address and is not installed.", fix: "Install Git, then try again." };

/** Downloads a GitHub repository at a ref (a commit or HEAD) as GitHub serves it, unpacked into `dest`. */
async function githubTarball(owner: string, repo: string, ref: string, dest: string, f: Fetch): Promise<{ ok: true } | { ok: false; reason: string; fix: string }> {
  const url = `https://codeload.github.com/${owner}/${repo}/tar.gz/${ref}`;
  let res: Response;
  try {
    res = await f(url, { redirect: "follow" });
  } catch (e) {
    return { ok: false, reason: `Could not reach GitHub: ${(e as Error).message}.`, fix: "Check the connection and try again." };
  }
  if (!res.ok) return { ok: false, reason: `GitHub answered ${res.status} for ${owner}/${repo}.`, fix: "Check the address, or install Git." };
  const tmp = `${dest}.tar`;
  mkdirSync(tmp, { recursive: true });
  try {
    untarSafe(gunzipSync(Buffer.from(await res.arrayBuffer())), tmp);
    const tops = readdirSync(tmp);
    if (tops.length !== 1) return { ok: false, reason: "GitHub's archive has an unexpected layout.", fix: "Install Git and try again." };
    renameSync(join(tmp, tops[0]), dest);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `GitHub's archive could not be unpacked: ${(e as Error).message}.`, fix: "Try again." };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** A copy of a marketplace's repository at its newest commit, in `dest`. */
async function fetchRepository(url: string, dest: string, f: Fetch): Promise<{ ok: true } | { ok: false; reason: string; fix: string }> {
  const gh = githubRepo(url);
  if (hasGit()) {
    const r = git(["clone", "--quiet", "--depth", "1", url, dest]);
    if (r.ok) return { ok: true };
    if (!gh) return { ok: false, reason: `Could not fetch ${url}: ${r.err || "git failed"}.`, fix: "Check the address and the connection." };
  }
  if (gh) return githubTarball(gh[1], gh[2], "HEAD", dest, f);
  return { ok: false, ...NO_GIT };
}

const nowIso = () => new Date().toISOString();

/** The marketplace's index as last read (the folder itself for a local one); null when never read. */
export function cachedMarketplace(cfg: MarketplaceConfig, root = pluginsDir()): { index: MarketplaceIndex; base: string; readAt?: string } | null {
  const base = isLocalFolder(cfg.url) ? cfg.url : join(root, CACHE, cfg.name);
  try {
    const read = readMarketplace(JSON.parse(readFileSync(join(base, MARKETPLACE_FILE), "utf8")));
    if (!read.ok) return null;
    let readAt: string | undefined;
    try {
      readAt = readFileSync(join(base, READ_AT), "utf8").trim();
    } catch {}
    return { index: read.index, base, ...(readAt ? { readAt } : {}) };
  } catch {
    return null;
  }
}

/** Fetches a marketplace into a staging folder and reads its index. */
async function stageMarketplace(url: string, root: string, f: Fetch): Promise<{ ok: true; index: MarketplaceIndex; staged: string | null; base: string } | { ok: false; reason: string; fix: string }> {
  if (isLocalFolder(url)) {
    const r = readIndexAt(url);
    return r.ok ? { ...r, staged: null, base: url } : r;
  }
  mkdirSync(join(root, CACHE), { recursive: true });
  const staged = join(root, CACHE, `.staging-${process.pid}-${randomBytes(4).toString("hex")}`);
  const got = await fetchRepository(url, staged, f);
  if (!got.ok) {
    rmSync(staged, { recursive: true, force: true });
    return got;
  }
  const r = readIndexAt(staged);
  if (!r.ok) {
    rmSync(staged, { recursive: true, force: true });
    return r;
  }
  writeFileSync(join(staged, READ_AT), nowIso() + "\n");
  return { ...r, staged, base: staged };
}

function readIndexAt(dir: string): { ok: true; index: MarketplaceIndex } | { ok: false; reason: string; fix: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, MARKETPLACE_FILE), "utf8"));
  } catch {
    return { ok: false, reason: `There is no readable ${MARKETPLACE_FILE} at its root.`, fix: "Give the address of a Latchworks marketplace." };
  }
  const read = readMarketplace(raw);
  if (!read.ok) return { ok: false, reason: `Its ${MARKETPLACE_FILE} is invalid: ${read.findings[0].path} ${read.findings[0].message}`, fix: read.findings[0].fix };
  return { ok: true, index: read.index };
}

/** Reads a marketplace again (a git one is fetched), keeping the copy; on failure the last copy stays. */
export async function refreshMarketplace(cfg: MarketplaceConfig, opts: PluginOptions = {}): Promise<{ index: MarketplaceIndex | null; base: string | null; readAt?: string; problem?: string; fix?: string }> {
  const { root, fetch: f } = here(opts);
  const got = await stageMarketplace(cfg.url, root, f);
  if (!got.ok) {
    const old = cachedMarketplace(cfg, root);
    return { index: old?.index ?? null, base: old?.base ?? null, ...(old?.readAt ? { readAt: old.readAt } : {}), problem: `${cfg.name} could not be read: ${got.reason}`, fix: got.fix };
  }
  if (got.staged) {
    const dest = join(root, CACHE, cfg.name);
    rmSync(dest, { recursive: true, force: true });
    renameSync(got.staged, dest);
    return { index: got.index, base: dest, readAt: nowIso() };
  }
  return { index: got.index, base: got.base, readAt: nowIso() };
}

/** Adds a marketplace (a git address or a local folder): read now, named by its index. */
export async function addMarketplace(source: string, opts: PluginOptions = {}): Promise<PluginResult & { marketplace?: string }> {
  const { root, fetch: f } = here(opts);
  const url = isLocalFolder(source) ? resolve(source) : source.trim();
  if (!url) return { ok: false, message: "Give the marketplace's address or folder.", fix: "Use a git address (https://…) or a local folder." };
  if (!isLocalFolder(url) && !/^(https:\/\/|ssh:\/\/|git@|file:\/\/)/.test(url)) return { ok: false, message: `${source} is neither a folder nor a git address.`, fix: "Use a git address (https://…) or a local folder." };
  const list = marketplaceConfigs(root);
  if (list.some((m) => normUrl(m.url) === normUrl(url))) return { ok: false, message: "That marketplace is already added.", fix: "Remove it first to add it again." };
  const got = await stageMarketplace(url, root, f);
  if (!got.ok) return { ok: false, message: got.reason, fix: got.fix };
  const name = got.index.name;
  if (list.some((m) => m.name === name)) {
    if (got.staged) rmSync(got.staged, { recursive: true, force: true });
    return { ok: false, message: `A marketplace named ${name} is already added.`, fix: `Remove ${name} first.` };
  }
  if (got.staged) {
    const dest = join(root, CACHE, name);
    rmSync(dest, { recursive: true, force: true });
    renameSync(got.staged, dest);
  }
  const official = isOfficialUrl(url);
  saveConfigs(root, [...list, { name, url, addedAt: nowIso() }]);
  const n = got.index.plugins.length;
  return official
    ? { ok: true, message: `Added ${name} with ${n} plug-in${n === 1 ? "" : "s"}.`, marketplace: name }
    : { ok: true, unreviewed: true, message: `Added ${name} with ${n} plug-in${n === 1 ? "" : "s"}. It is not reviewed by the Latchworks maintainers.`, fix: "Install only plug-ins you trust.", marketplace: name };
}

/** Removes a marketplace; the plug-ins installed from it stay. */
export function removeMarketplace(name: string, opts: PluginOptions = {}): PluginResult {
  const { root } = here(opts);
  const list = marketplaceConfigs(root);
  if (!list.some((m) => m.name === name)) return { ok: false, message: `There is no marketplace ${name}.`, fix: `Marketplaces: ${list.map((m) => m.name).join(", ") || "none"}.` };
  saveConfigs(root, list.filter((m) => m.name !== name));
  rmSync(join(root, CACHE, name), { recursive: true, force: true });
  return { ok: true, message: `Removed ${name}. Plug-ins installed from it stay installed.` };
}

// ---------- what is installed ----------

/** The bundled packages and sign-off tools, as pre-installed plug-ins. */
export function bundledPlugins(): InstalledPlugin[] {
  const out: InstalledPlugin[] = [];
  const dir = pdksDir();
  if (existsSync(dir)) {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || !existsSync(join(dir, e.name, PLUGIN_MANIFEST))) continue;
      const p = loadPluginFolder(join(dir, e.name), { app: "dev" });
      if (p.manifest) out.push(rowOf(p, { bundled: true }));
    }
  }
  const tools = signoffToolsDir();
  if (tools) {
    const ids = readdirSync(tools).filter((t) => existsSync(join(tools, t, "tool.json"))).sort();
    if (ids.length) out.push({ id: "signoff-tools", name: "Sign-off tools", version: SIGNOFF_TOOLS_RELEASE, publisher: "Latchworks", license: "GPL-3.0-or-later", description: "KLayout, Magic, Netgen and FastHenry built for this computer.", dir: tools, bundled: true, marketplace: null, enabled: true, provides: { pdks: [], tools: ids, symbols: [], skills: [], scripts: [] } });
  }
  return out;
}

function rowOf(p: LoadedPlugin, extra: { bundled: boolean }): InstalledPlugin {
  const m = p.manifest!;
  return {
    id: m.id, name: m.name, version: m.version, publisher: m.publisher, license: m.license,
    ...(m.description ? { description: m.description } : {}), ...(m.homepage ? { homepage: m.homepage } : {}),
    dir: p.dir, bundled: extra.bundled, marketplace: p.record?.marketplace ?? null, enabled: p.enabled,
    ...(p.problem ? { problem: p.problem, fix: p.fix } : {}),
    provides: p.enabled ? contentsOf(p.files) : { pdks: [], tools: [], symbols: [], skills: [], scripts: [] },
  };
}

/** The installed plug-ins (and those off, with why) and the bundled ones. */
export function installedPluginRows(opts: PluginOptions = {}): InstalledPlugin[] {
  const { root, app } = here(opts);
  const bundled = bundledPlugins();
  const installed = installedPlugins(root, { app }).map((p): InstalledPlugin => {
    if (!p.manifest) {
      const id = basename(p.dir);
      return { id, name: id, version: "?", publisher: "?", license: "?", dir: p.dir, bundled: false, marketplace: p.record?.marketplace ?? null, enabled: false, problem: p.problem, fix: p.fix, provides: { pdks: [], tools: [], symbols: [], skills: [], scripts: [] } };
    }
    const row = rowOf(p, { bundled: false });
    // An off plug-in still names the PDKs its manifest would bring, so a project can say which one is off.
    if (!p.enabled) {
      const pdkIds = (p.manifest.provides.pdks ?? []).map((rel) => {
        try {
          const f = insidePlugin(p.dir, rel);
          return f ? String(JSON.parse(readFileSync(f, "utf8")).id ?? "") : "";
        } catch {
          return "";
        }
      }).filter(Boolean);
      row.provides = { ...row.provides, pdks: pdkIds };
    }
    return row;
  });
  const byId = new Set(installed.map((p) => p.id));
  for (const p of installed) if (bundled.some((b) => b.id === p.id)) p.replaces = true;
  return [...bundled.filter((b) => !byId.has(b.id)), ...installed];
}

/** Every plug-in here and every marketplace's, with what can be installed or updated. */
export async function pluginsReport(opts: PluginOptions = {}): Promise<PluginsReport> {
  const h = here(opts);
  const installed = installedPluginRows(opts);
  const marketplaces: MarketplaceStatus[] = [];
  for (const cfg of marketplaceConfigs(h.root)) {
    type Read = { index: MarketplaceIndex | null; base: string | null; readAt?: string; problem?: string; fix?: string };
    const read: Read = opts.refresh === false ? ((): Read => {
      const c = cachedMarketplace(cfg, h.root);
      return c ? { index: c.index, base: c.base, ...(c.readAt ? { readAt: c.readAt } : {}) } : { index: null, base: null, problem: `${cfg.name} has not been read yet.`, fix: "Refresh the list." };
    })() : await refreshMarketplace(cfg, opts);
    const rows = (read.index?.plugins ?? []).map((e) => {
      const mine = installed.find((p) => p.id === e.id);
      return { ...e, installedVersion: mine?.version ?? null, update: !!mine && isNewerVersion(mine.version, e.version) };
    });
    marketplaces.push({ name: cfg.name, url: cfg.url, official: !!cfg.official, ...(read.index?.description ? { description: read.index.description } : {}), ...(read.readAt ? { readAt: read.readAt } : {}), ...(read.problem ? { problem: read.problem, fix: read.fix } : {}), plugins: rows });
  }
  return { api: PLUGIN_API_VERSION, app: h.app, dir: h.root, installed, marketplaces };
}

/** What to say when a project's PDK is not installed, from the marketplaces as last read (no network). */
export function missingPdk(pdkId: string, opts: PluginOptions = {}): { message: string; fix: string; plugin: string | null } {
  const { root } = here(opts);
  const markets = marketplaceConfigs(root).map((cfg) => ({ name: cfg.name, official: !!cfg.official, plugins: cachedMarketplace(cfg, root)?.index.plugins ?? [] }));
  return missingPdkMessage(pdkId, markets, installedPluginRows(opts));
}

// ---------- installing ----------

/** Copies a plug-in's folder (not .git); a symbolic link anywhere in it is refused. */
function copyTree(from: string, to: string): string | null {
  const walk = (rel: string): string | null => {
    for (const e of readdirSync(join(from, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (r === ".git") continue;
      if (lstatSync(join(from, r)).isSymbolicLink()) return r;
      if (e.isDirectory()) {
        const bad = walk(r);
        if (bad) return bad;
      }
    }
    return null;
  };
  const link = walk("");
  if (link) return `It holds a symbolic link (${link}), which plug-ins may not.`;
  cpSync(from, to, { recursive: true, filter: (src) => basename(src) !== ".git" || resolve(src) === resolve(from) });
  return null;
}

type Fail = { ok: false; reason: string; fix: string };

/** The plug-in's files from a git repository at a commit (a folder of it with `path`), copied into `dest`. */
async function fetchGitSource(url: string, commit: string, path: string | undefined, dest: string, work: string, f: Fetch): Promise<{ ok: true } | Fail> {
  const tree = join(work, "tree");
  const gh = githubRepo(url);
  let got = false;
  if (gh) got = (await githubTarball(gh[1], gh[2], commit, tree, f)).ok;
  if (!got) {
    if (!hasGit()) return { ok: false, ...NO_GIT };
    rmSync(tree, { recursive: true, force: true });
    mkdirSync(tree, { recursive: true });
    if (!git(["init", "--quiet"], tree).ok) return { ok: false, reason: "git could not start a folder to fetch into.", fix: "Check the free disk space and try again." };
    const shallow = git(["fetch", "--quiet", "--depth", "1", url, commit], tree);
    if (!shallow.ok) {
      const full = git(["fetch", "--quiet", url], tree);
      if (!full.ok) return { ok: false, reason: `Could not fetch ${url}: ${full.err || shallow.err}.`, fix: "Check the connection and the marketplace's address." };
    }
    const co = git(["checkout", "--quiet", commit], tree);
    if (!co.ok) return { ok: false, reason: `The commit ${commit.slice(0, 12)} is not in ${url}.`, fix: "The marketplace pins a commit that is gone: tell its maintainers." };
  }
  const from = path ? insidePlugin(tree, path) : tree;
  if (!from || !existsSync(from)) return { ok: false, reason: `The repository has no folder ${path}.`, fix: "The marketplace's entry is wrong: tell its maintainers." };
  const bad = copyTree(from, dest);
  return bad ? { ok: false, reason: bad, fix: "Tell the plug-in's author." } : { ok: true };
}

/** Downloads a pinned archive into `file`, refused unless its SHA-256 (and size, when pinned) match. */
async function downloadPinned(url: string, file: string, pin: { sha256: string; size?: number | null }, what: string, f: Fetch): Promise<{ ok: true } | Fail> {
  let res: Response;
  try {
    res = await f(url, { redirect: "follow" });
  } catch (e) {
    return { ok: false, reason: `Downloading ${what} failed: ${(e as Error).message}.`, fix: "Check the connection and try again." };
  }
  if (!res.ok || !res.body) return { ok: false, reason: `Downloading ${what} failed: ${res.status} ${res.statusText}.`, fix: "Check the connection and try again." };
  const got = await hashCopy(res.body as unknown as AsyncIterable<Uint8Array>, file);
  if (pin.size && got.size !== pin.size) return { ok: false, reason: `${what} is ${got.size} bytes, not the ${pin.size} pinned.`, fix: "Nothing was installed. Try again; if it fails again, the file was changed upstream." };
  if (got.sha256 !== pin.sha256.toLowerCase()) return { ok: false, reason: `${what} does not match its pinned SHA-256.`, fix: "Nothing was installed. Do not install it from elsewhere: the file was changed upstream." };
  return { ok: true };
}

/** Unpacks an archive into `into`, refusing an entry that would replace a file already there. */
function mergeArchive(file: string, into: string, work: string): string | null {
  const tmp = join(work, `arc-${randomBytes(3).toString("hex")}`);
  mkdirSync(tmp);
  try {
    untarSafe(gunzipSync(readFileSync(file)), tmp);
  } catch (e) {
    return `The archive could not be unpacked: ${(e as Error).message}.`;
  }
  for (const rel of listFiles(tmp)) {
    if (rel === PLUGIN_MANIFEST || rel === INSTALL_RECORD) return `The archive holds ${rel}, which it may not.`;
    if (existsSync(join(into, rel))) return `The archive would replace ${rel}.`;
  }
  cpSync(tmp, into, { recursive: true, verbatimSymlinks: true });
  return null;
}

/** The marketplace entry for a plug-in: in the one named, else the official one first. */
async function findEntry(id: string, marketplace: string | undefined, opts: PluginOptions): Promise<{ ok: true; entry: MarketplaceEntry; cfg: MarketplaceConfig; base: string } | Fail> {
  const { root } = here(opts);
  const configs = marketplaceConfigs(root).filter((m) => !marketplace || m.name === marketplace);
  if (marketplace && !configs.length) return { ok: false, reason: `There is no marketplace ${marketplace}.`, fix: "Add it first." };
  if (!configs.length) return { ok: false, reason: "No marketplace is added.", fix: "Add one first." };
  const hits: { entry: MarketplaceEntry; cfg: MarketplaceConfig; base: string }[] = [];
  const problems: string[] = [];
  for (const cfg of [...configs].sort((a, b) => Number(!!b.official) - Number(!!a.official))) {
    const read = opts.refresh === false ? cachedMarketplace(cfg, root) : await refreshMarketplace(cfg, opts);
    if (read && "problem" in read && read.problem && !read.index) problems.push(read.problem);
    const entry = read?.index?.plugins.find((p) => p.id === id);
    if (entry && read?.base) hits.push({ entry, cfg, base: read.base });
  }
  if (!hits.length) return { ok: false, reason: `No marketplace has a plug-in ${id}.${problems.length ? ` ${problems[0]}` : ""}`, fix: "Check the name, or add the marketplace that has it." };
  return { ok: true, ...hits[0] };
}

/**
 * Installs (or reinstalls) a plug-in from a marketplace. Never throws; the result says what
 * happened and what to do.
 */
export async function installPlugin(id: string, opts: PluginOptions & { marketplace?: string } = {}): Promise<PluginResult> {
  const h = here(opts);
  if (!isPluginId(id)) return { ok: false, message: `"${id}" is not a plug-in id.`, fix: "Use the id the marketplace lists." };
  const found = await findEntry(id, opts.marketplace, opts);
  if (!found.ok) return { ok: false, message: found.reason, fix: found.fix };
  const { entry, cfg, base } = found;
  mkdirSync(h.root, { recursive: true });
  const work = join(h.root, `.staging-${id}-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(work, { recursive: true });
  const src = join(work, "plugin");
  const label = entry.name ?? id;
  try {
    // 1. The files, as the marketplace pins them.
    const s = entry.source;
    if ("git" in s) {
      const r = await fetchGitSource(s.git, s.commit, s.path, src, work, h.fetch);
      if (!r.ok) return { ok: false, message: r.reason, fix: r.fix };
    } else if ("url" in s) {
      const file = join(work, "source.tar.gz");
      const r = await downloadPinned(s.url, file, { sha256: entry.sha256, size: entry.size ?? null }, label, h.fetch);
      if (!r.ok) return { ok: false, message: r.reason, fix: r.fix };
      const tmp = join(work, "unpacked");
      mkdirSync(tmp);
      try {
        untarSafe(gunzipSync(readFileSync(file)), tmp);
      } catch (e) {
        return { ok: false, message: `${label} could not be unpacked: ${(e as Error).message}.`, fix: "Nothing was installed. Tell the plug-in's author." };
      }
      const top = existsSync(join(tmp, PLUGIN_MANIFEST)) ? tmp : readdirSync(tmp).length === 1 ? join(tmp, readdirSync(tmp)[0]) : tmp;
      const bad = copyTree(top, src);
      if (bad) return { ok: false, message: bad, fix: "Tell the plug-in's author." };
    } else {
      const from = insidePlugin(base, s.path);
      if (!from || !existsSync(from)) return { ok: false, message: `${cfg.name} has no folder ${s.path}.`, fix: "Tell the marketplace's maintainers." };
      const bad = copyTree(from, src);
      if (bad) return { ok: false, message: bad, fix: "Tell the plug-in's author." };
    }
    if (!("url" in s) && pluginTreeSha256(src) !== entry.sha256.toLowerCase()) return { ok: false, message: `${label}'s files do not match the SHA-256 ${cfg.name} pins.`, fix: "Nothing was installed. Tell the marketplace's maintainers." };
    // 2. The manifest, and whether it fits this Latchworks.
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(src, PLUGIN_MANIFEST), "utf8"));
    } catch {
      return { ok: false, message: `${label} has no readable ${PLUGIN_MANIFEST}.`, fix: "Nothing was installed. Tell the plug-in's author." };
    }
    const read = readManifest(raw);
    if (!read.ok) return { ok: false, message: `${label}'s manifest is invalid: ${read.findings[0].path} ${read.findings[0].message}`, fix: "Nothing was installed. Tell the plug-in's author." };
    const m = read.manifest;
    if (m.id !== entry.id || m.version !== entry.version) return { ok: false, message: `${cfg.name} lists ${entry.id} ${entry.version}, but its manifest is ${m.id} ${m.version}.`, fix: "Nothing was installed. Tell the marketplace's maintainers." };
    const fit = pluginFit(m, { app: h.app });
    if (fit) return { ok: false, message: fit.reason, fix: fit.fix };
    // 3. Its binaries for this computer.
    if (m.archives && Object.keys(m.archives).length) {
      const arc = pluginArchiveFor(m, h.platform);
      if (!arc) return { ok: false, message: `${m.name} is not built for this computer.`, fix: "Ask its author for a build, or install the program yourself." };
      const file = join(work, "archive.tar.gz");
      const r = await downloadPinned(arc.archive.url, file, arc.archive, `${m.name}'s archive`, h.fetch);
      if (!r.ok) return { ok: false, message: r.reason, fix: r.fix };
      const bad = mergeArchive(file, src, work);
      if (bad) return { ok: false, message: bad, fix: "Nothing was installed. Tell the plug-in's author." };
    }
    // 4. Every file, as `plugin check` reads them; a tool's program made runnable.
    const check = checkPlugin(src, { installing: true, app: h.app });
    const first = check.findings.find((x) => x.severity === "error");
    if (first) return { ok: false, message: `${m.name} does not pass its check: ${first.path ? `${first.path}: ` : ""}${first.message}`, fix: "Nothing was installed. Tell the plug-in's author." };
    for (const rel of m.provides.tools ?? []) {
      try {
        const spec = JSON.parse(readFileSync(join(src, rel), "utf8"));
        const prog = spec.program ? insidePlugin(join(src, rel, ".."), spec.program) : null;
        if (prog && process.platform !== "win32" && !(statSync(prog).mode & 0o111)) chmodSync(prog, 0o755);
      } catch {}
    }
    writeFileSync(join(src, INSTALL_RECORD), JSON.stringify({ id: m.id, version: m.version, marketplace: cfg.name, source: entry.source, sha256: entry.sha256, installedAt: nowIso() }, null, 2) + "\n");
    // 5. Into place: the old copy aside, the new one in, the old one removed (or put back).
    const dest = join(h.root, id);
    const old = existsSync(dest) ? join(work, "previous") : null;
    if (old) renameSync(dest, old);
    try {
      renameSync(src, dest);
    } catch (e) {
      if (old) renameSync(old, dest);
      return { ok: false, message: `${m.name} could not be moved into place: ${(e as Error).message}.`, fix: "Close anything that uses it and try again." };
    }
    const row = installedPluginRows(opts).find((p) => p.id === id);
    return { ok: true, message: `${m.name} ${m.version} is installed.`, ...(row ? { plugin: row } : {}), ...(cfg.official ? {} : { unreviewed: true }) };
  } catch (e) {
    return { ok: false, message: `Installing ${label} failed: ${(e as Error).message}.`, fix: "Nothing was installed. Check the connection and the free disk space, then try again." };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Updates one plug-in, or every installed one, to its marketplace's newer version. */
export async function updatePlugins(id: string | undefined, opts: PluginOptions & { marketplace?: string } = {}): Promise<PluginResult[]> {
  const report = await pluginsReport(opts);
  const rows = report.installed.filter((p) => !id || p.id === id);
  if (id && !rows.length) return [{ ok: false, message: `${id} is not installed.`, fix: "Install it first." }];
  const out: PluginResult[] = [];
  for (const p of rows) {
    const markets = report.marketplaces.filter((m) => (opts.marketplace ? m.name === opts.marketplace : !p.marketplace || m.name === p.marketplace));
    const entry = markets.flatMap((m) => m.plugins.map((x) => ({ ...x, market: m.name }))).find((x) => x.id === p.id);
    if (!entry) {
      if (id) out.push({ ok: true, message: `No marketplace lists ${p.name}; it stays at ${p.version}.` });
      continue;
    }
    if (!isNewerVersion(p.version, entry.version) && p.enabled) {
      if (id) out.push({ ok: true, message: `${p.name} ${p.version} is up to date.` });
      continue;
    }
    out.push(await installPlugin(p.id, { ...opts, marketplace: entry.market, refresh: false }));
  }
  if (!id && !out.length) out.push({ ok: true, message: "Every plug-in is up to date." });
  return out;
}

/** Removes an installed plug-in; a bundled one cannot be removed. */
export function removePlugin(id: string, opts: PluginOptions = {}): PluginResult {
  const { root } = here(opts);
  const dir = isPluginId(id) ? join(root, id) : null;
  if (!dir || !existsSync(dir)) {
    if (bundledPlugins().some((p) => p.id === id)) return { ok: false, message: `${id} ships with Latchworks and cannot be removed.`, fix: "Leave it, or install a newer version over it." };
    return { ok: true, message: `${id} is not installed.` };
  }
  const trash = join(root, `.removing-${id}-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    renameSync(dir, trash);
    rmSync(trash, { recursive: true, force: true });
  } catch (e) {
    return { ok: false, message: `${id} could not be removed: ${(e as Error).message}.`, fix: "Close anything that uses it and try again." };
  }
  return { ok: true, message: `${id} is removed.` };
}

/** Whether `p` names a folder (for `plugin check` and `plugin test`, which take a folder). */
export const isFolder = (p: string) => (isAbsolute(p) || existsSync(p)) && existsSync(p) && statSync(p).isDirectory();

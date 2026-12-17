// Installs, finds and removes the on-demand add-ons of core/addons.ts (Node: CLI, dev backend,
// MCP server, tests), and says where a WebAssembly add-on's module is (`wasmAddonInfo`). The desktop app does the same in app/src-tauri/src/addons.rs.
//
// Install: the pinned archive (.tar.gz) is downloaded into a staging folder beside the add-ons
// while its SHA-256 is computed, refused unless hash and size match the pin, unpacked with every
// entry kept inside the folder (links only to targets inside it), its tool.json and program
// checked, and only then moved into place with a rename; a previous copy is put back if that
// fails. Nothing half-installed is ever left where Latchworks looks.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { pluginTool } from "./plugins-installed.ts";
import { addonArchiveFor, addonById, addonKind, addonPlatform, addonSource, addonToolSpecProblem, ADDONS, wasmContentDigestText, checkAddonArchive, safeEntryPath, safeLinkTarget, type Addon, type AddonCatalog, type AddonPlatform, type AddonResult, type AddonsReport, type AddonStatus, type AddonToolSpec, ADDON_CATALOG } from "./addons.ts";

/** Where add-ons live: LATCHWORKS_ADDONS, else `<cache>/addons` (LATCHWORKS_CACHE, else ~/.cache/latchworks). */
export function addonsDir(): string {
  const forced = process.env.LATCHWORKS_ADDONS;
  if (forced) return resolve(forced);
  return join(resolve(process.env.LATCHWORKS_CACHE ?? join(homedir(), ".cache", "latchworks")), "addons");
}

export const thisPlatform = (): AddonPlatform | null => addonPlatform(process.platform, process.arch);

export interface AddonLaunch {
  program: string;
  version: string | null;
  /** The installed add-on, else an enabled plug-in that provides the tool (core/plugins-installed.ts). */
  source: "addon" | "plugin";
  prefixArgs: string[];
  env: Record<string, string>;
  paths: "native";
}

function readSpec(dir: string): AddonToolSpec | null {
  try {
    return JSON.parse(readFileSync(join(dir, "tool.json"), "utf8"));
  } catch {
    return null;
  }
}

/** A WebAssembly add-on's files (installed, or shipped with the app): folder, module and loader, which the caller loads itself. */
export interface WasmAddonInfo {
  id: string;
  dir: string;
  /** The `.wasm` module (absolute). */
  wasm: string;
  /** The JavaScript loader (absolute), when the add-on ships one. */
  entry: string | null;
  version: string | null;
  /** The installed add-on, or the copy the app ships (`<resources>/<id>`) or setup cached (`<cache>/engines/<id>-wasm-<version>`). */
  source: "addon" | "bundled";
  /** The content hash its tool.json states (`AddonToolSpec.contentSha256`); null when it states none. `wasmContentSha256` measures it. */
  contentSha256: string | null;
}

const isFile = (f: string) => {
  try {
    return statSync(f).isFile();
  } catch {
    return false;
  }
};

/**
 * Where an installed WebAssembly add-on's files are, for the CLI, the MCP server (its single
 * executable reads the module from the add-on's folder, not from its own bundle) and tests;
 * null when it is not installed, broken or not a WebAssembly add-on.
 */
export function wasmAddonInfo(id: string, root = addonsDir(), catalog: AddonCatalog = ADDON_CATALOG): WasmAddonInfo | null {
  return wasmAddonAt(join(root, id), id, "addon", catalog);
}

/** The WebAssembly add-on `id` laid out in `dir` (tool.json, module, loader), or null. */
export function wasmAddonAt(dir: string, id: string, source: "addon" | "bundled", catalog: AddonCatalog = ADDON_CATALOG): WasmAddonInfo | null {
  const addon = catalog.addons.find((a) => a.id === id);
  if (!addon || addonKind(addon) !== "wasm") return null;
  const spec = readSpec(dir);
  if (!spec || addonToolSpecProblem(addon, spec)) return null;
  const wasm = resolve(dir, spec.wasm!);
  if (!isFile(wasm)) return null;
  const entry = spec.entry ? resolve(dir, spec.entry) : null;
  if (entry && !isFile(entry)) return null;
  return { id, dir: resolve(dir), wasm, entry, version: spec.version ?? null, source, contentSha256: spec.contentSha256 ?? null };
}

/**
 * Where a copy of a WebAssembly add-on that ships with Latchworks may be, in order: the app's
 * resources (`<LATCHWORKS_RESOURCES>/<id>`, what tools/bundle.ts writes) and the setup cache
 * (`<cache>/engines/<id>-wasm-<version>`, then `<cache>/engines/<id>-wasm`, what `npm run setup` writes).
 */
export function bundledWasmAddonDirs(id: string, opts: { resources?: string | null; cache?: string } = {}, catalog: AddonCatalog = ADDON_CATALOG): string[] {
  const addon = catalog.addons.find((a) => a.id === id);
  const resources = opts.resources === undefined ? (process.env.LATCHWORKS_RESOURCES ? resolve(process.env.LATCHWORKS_RESOURCES) : null) : opts.resources;
  const cache = opts.cache ?? resolve(process.env.LATCHWORKS_CACHE ?? join(homedir(), ".cache", "latchworks"));
  return [...(resources ? [join(resources, id)] : []), ...(addon ? [join(cache, "engines", `${id}-wasm-${addon.version}`)] : []), join(cache, "engines", `${id}-wasm`)];
}

/** The copy of a WebAssembly add-on that ships with Latchworks (`bundledWasmAddonDirs`), or null. */
export function bundledWasmAddon(id: string, opts: { resources?: string | null; cache?: string; catalog?: AddonCatalog } = {}): WasmAddonInfo | null {
  for (const dir of bundledWasmAddonDirs(id, opts, opts.catalog)) {
    const info = wasmAddonAt(dir, id, "bundled", opts.catalog);
    if (info) return info;
  }
  return null;
}

/** The Yosys WebAssembly that ships with Latchworks (the app's resources or the setup cache), or null. */
export const bundledYosysInfo = (opts: { resources?: string | null; cache?: string } = {}) => bundledWasmAddon("yosys", opts);

/** The add-on as Latchworks would load it: the installed add-on, else the bundled copy. */
export function wasmAddonInUse(id: string, opts: { root?: string; resources?: string | null; cache?: string; catalog?: AddonCatalog } = {}): WasmAddonInfo | null {
  return wasmAddonInfo(id, opts.root ?? addonsDir(), opts.catalog) ?? bundledWasmAddon(id, opts);
}

function listFiles(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

const contentMemo = new Map<string, { stamp: string; sha256: string }>();

/**
 * Measures a WebAssembly add-on folder's content hash (`wasmContentDigestText`): every file but
 * tool.json, MANIFEST and LICENSE, so the same release has the same hash wherever it was unpacked
 * from. Remembered per folder until a file's size or time changes.
 */
export function wasmContentSha256(dir: string): string {
  const files = listFiles(dir);
  const stamp = files.map((f) => {
    const st = statSync(join(dir, f));
    return `${f}:${st.size}:${st.mtimeMs}`;
  }).join("|");
  const memo = contentMemo.get(resolve(dir));
  if (memo && memo.stamp === stamp) return memo.sha256;
  const text = wasmContentDigestText(files.map((path) => ({ path, sha256: createHash("sha256").update(readFileSync(join(dir, path))).digest("hex") })));
  const sha256 = createHash("sha256").update(text).digest("hex");
  contentMemo.set(resolve(dir), { stamp, sha256 });
  return sha256;
}

/** A file of an installed add-on (a WebAssembly module's resources), or null when it is not there. */
export function addonAssetPath(id: string, rel: string, root = addonsDir()): string | null {
  const safe = safeEntryPath(rel);
  if (!addonById(id) || safe === null) return null;
  const f = join(root, id, ...safe.split("/"));
  return isFile(f) ? f : null;
}

/**
 * How to start an installed add-on's program, else that of an enabled plug-in providing the tool
 * (`tools` in its manifest, the same tool.json form); null when neither is installed (or broken,
 * or WebAssembly).
 */
export function addonLaunch(id: string, root = addonsDir(), plugins?: string): AddonLaunch | null {
  const addon = addonById(id);
  if (addon && addonKind(addon) !== "executable") return null;
  const dir = join(root, id);
  const spec = addon ? readSpec(dir) : null;
  if (addon && spec && !addonToolSpecProblem(addon, spec)) {
    const program = resolve(dir, spec.program!);
    if (existsSync(program)) return launchOf(dir, program, spec, "addon");
  }
  const tool = pluginTool(id, plugins);
  if (!tool?.spec.program) return null;
  return launchOf(tool.dir, resolve(tool.dir, tool.spec.program), tool.spec, "plugin");
}

function launchOf(dir: string, program: string, spec: { version?: string; args?: string[]; env?: Record<string, string> }, source: AddonLaunch["source"]): AddonLaunch {
  const fill = (s: string) => s.replaceAll("{dir}", dir.replace(/\\/g, "/"));
  return { program, version: spec.version ?? null, source, prefixArgs: (spec.args ?? []).map(fill), env: Object.fromEntries(Object.entries(spec.env ?? {}).map(([k, v]) => [k, fill(v)])), paths: "native" };
}

/** The program of an add-on found outside Latchworks: its variable when it names a file, else PATH. */
function ownProgram(addon: Addon, path = process.env.PATH ?? ""): { program: string; source: "env" | "path" } | null {
  const v = process.env[addon.env];
  if (v && existsSync(v) && statSync(v).isFile()) return { program: v, source: "env" };
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const d of path.split(delimiter)) {
    if (!d) continue;
    for (const n of [...new Set([addon.program, addon.program.toLowerCase()])]) {
      for (const ext of exts) {
        const f = join(d, n + ext);
        try {
          if (statSync(f).isFile()) return { program: f, source: "path" };
        } catch {
          // not here
        }
      }
    }
  }
  return null;
}

/** Every add-on's state here. */
export function listAddons(opts: { root?: string; platform?: AddonPlatform | null; catalog?: AddonCatalog; resources?: string | null; cache?: string } = {}): AddonStatus[] {
  const root = opts.root ?? addonsDir();
  const platform = opts.platform === undefined ? thisPlatform() : opts.platform;
  const catalog = opts.catalog ?? ADDON_CATALOG;
  return catalog.addons.map((addon) => {
    const src = addonSource(addon.id, platform, catalog);
    const dir = join(root, addon.id);
    const spec = readSpec(dir);
    const kind = addonKind(addon);
    const launch = kind === "wasm" ? null : addonLaunch(addon.id, root);
    const fromPlugin = launch?.source === "plugin";
    const wasm = kind === "wasm" ? wasmAddonInfo(addon.id, root, catalog) : null;
    const bundled = kind === "wasm" && !wasm ? bundledWasmAddon(addon.id, { ...(opts.resources !== undefined ? { resources: opts.resources } : {}), ...(opts.cache ? { cache: opts.cache } : {}), catalog }) : null;
    const installed = fromPlugin ? null : (launch?.program ?? wasm?.wasm ?? null);
    const env = process.env[addon.env];
    const own = ownProgram(addon);
    const using = own?.source === "env" ? own : installed ? { program: installed, source: "addon" as const } : fromPlugin ? { program: launch!.program, source: "plugin" as const } : bundled ? { program: bundled.wasm, source: "bundled" as const } : own;
    const inUse = using?.source === "addon" ? wasm : using?.source === "bundled" ? bundled : null;
    return {
      id: addon.id, name: addon.name, description: addon.description, version: addon.version, license: addon.license, homepage: addon.homepage, capabilities: addon.capabilities, kind,
      platform, available: src.ok, size: src.ok ? src.size : null,
      installed: !!installed, installedVersion: installed ? (spec?.version ?? null) : null, path: dir,
      program: using?.program ?? null, source: using?.source ?? null,
      ...(kind === "wasm" ? { contentSha256: inUse ? (inUse.contentSha256 ?? wasmContentSha256(inUse.dir)) : null } : {}),
      ...(src.ok ? {} : { problem: src.reason, fix: src.fix }),
      ...(env && own?.source !== "env" ? { problem: `${addon.env} is set to "${env}", which is not a file.`, fix: `Point ${addon.env} at the ${addon.name} program or unset it.` } : {}),
    };
  });
}

export type InstallResult = AddonResult;

/** The report the CLI and the dev backend give. */
export function addonsReport(root = addonsDir()): AddonsReport {
  return { release: ADDON_CATALOG.release, dir: root, addons: listAddons({ root }) };
}

/**
 * Installs an add-on: the pinned archive for this computer (downloaded with `fetch`), or a
 * local `archive` file, which must match the pin when there is one (`trustLocal` skips that: tests).
 * Never throws; the result says what happened and what to do.
 */
export async function installAddon(
  id: string,
  opts: { root?: string; platform?: AddonPlatform | null; catalog?: AddonCatalog; archive?: string; trustLocal?: boolean; fetch?: typeof fetch; onProgress?: (done: number, total: number | null) => void } = {},
): Promise<InstallResult> {
  const root = opts.root ?? addonsDir();
  const catalog = opts.catalog ?? ADDON_CATALOG;
  const platform = opts.platform === undefined ? thisPlatform() : opts.platform;
  const addon = catalog.addons.find((a) => a.id === id);
  const src = addonSource(id, platform, catalog);
  if (!addon) return { ok: false, message: (src as { reason: string }).reason, fix: (src as { fix: string }).fix };
  // A local archive (a build of tools/addons/build-*.sh) may stand in while this platform's pin
  // is still unpublished; a pinned archive must match its pin wherever it comes from.
  const unpublished = addonArchiveFor(addon, platform)?.archive.sha256 === null;
  const local = !!opts.archive && (opts.trustLocal || unpublished);
  if (!src.ok && !local) return { ok: false, message: src.reason, fix: src.fix };
  mkdirSync(root, { recursive: true });
  const staging = join(root, `.staging-${id}-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(staging, { recursive: true });
  try {
    const file = join(staging, "archive.tar.gz");
    let got: { sha256: string; size: number };
    if (opts.archive) got = await hashCopy(createReadStream(opts.archive), file);
    else {
      const s = src as Extract<typeof src, { ok: true }>;
      const res = await (opts.fetch ?? fetch)(s.url, { redirect: "follow" });
      if (!res.ok || !res.body) return { ok: false, message: `Downloading the ${addon.name} add-on failed: ${res.status} ${res.statusText} from ${s.url}.`, fix: "Check the connection and try again." };
      const total = Number(res.headers.get("content-length")) || s.size;
      got = await hashCopy(res.body as unknown as AsyncIterable<Uint8Array>, file, (n) => opts.onProgress?.(n, total));
    }
    if (src.ok && !(opts.archive && opts.trustLocal)) {
      const check = checkAddonArchive(addon, src, got);
      if (!check.ok) return { ok: false, message: check.reason, fix: check.fix };
    }
    const unpacked = join(staging, "unpacked");
    mkdirSync(unpacked);
    try {
      untarSafe(gunzipSync(readFileSync(file)), unpacked);
    } catch (e) {
      return { ok: false, message: `The ${addon.name} archive could not be unpacked: ${(e as Error).message}`, fix: "Nothing was installed. Try again; if it fails again, the archive is damaged and needs a Latchworks update." };
    }
    // The archive holds the add-on's folder (`<id>/tool.json`) or its contents (`tool.json`).
    const top = existsSync(join(unpacked, "tool.json")) ? unpacked : join(unpacked, id);
    const spec = readSpec(top);
    const problem = addonToolSpecProblem(addon, spec);
    if (problem) return { ok: false, message: problem, fix: "Nothing was installed. The archive is not a Latchworks add-on: update Latchworks or report it." };
    if (addonKind(addon) === "wasm") {
      // A module and its loader are data: present and regular files, never made executable.
      for (const rel of [spec!.wasm!, ...(spec!.entry ? [spec!.entry] : [])]) {
        if (!isFile(resolve(top, rel))) return { ok: false, message: `The ${addon.name} add-on has no file at ${rel}.`, fix: "Nothing was installed. The archive is incomplete: update Latchworks or report it." };
      }
    } else {
      const program = resolve(top, spec!.program!);
      if (!existsSync(program) || !statSync(program).isFile()) return { ok: false, message: `The ${addon.name} add-on has no program at ${spec!.program}.`, fix: "Nothing was installed. The archive is incomplete: update Latchworks or report it." };
      if (process.platform !== "win32" && !(statSync(program).mode & 0o111)) chmodSync(program, 0o755);
    }
    // Into place: the old copy aside, the new one in, the old one removed (or put back).
    const dest = join(root, id);
    const old = existsSync(dest) ? join(staging, "previous") : null;
    if (old) renameSync(dest, old);
    try {
      renameSync(top, dest);
    } catch (e) {
      if (old) renameSync(old, dest);
      return { ok: false, message: `The ${addon.name} add-on could not be moved into ${dest}: ${(e as Error).message}`, fix: "Close anything that uses it and try again." };
    }
    const status = listAddons({ root, platform, catalog }).find((s) => s.id === id)!;
    return { ok: true, message: `${addon.name} ${spec!.version ?? addon.version} is installed in ${dest}.`, status };
  } catch (e) {
    return { ok: false, message: `Installing the ${addon.name} add-on failed: ${(e as Error).message}`, fix: "Nothing was installed. Check the connection and the free disk space, then try again." };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Removes an installed add-on's folder. */
export function removeAddon(id: string, root = addonsDir()): InstallResult {
  const addon = addonById(id);
  if (!addon) return { ok: false, message: `There is no add-on "${id}".`, fix: `Choose one of ${ADDONS.map((a) => a.id).join(", ")}.` };
  const dir = join(root, id);
  if (!existsSync(dir)) return { ok: true, message: `${addon.name} is not installed.` };
  const trash = join(root, `.removing-${id}-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    renameSync(dir, trash);
    rmSync(trash, { recursive: true, force: true });
  } catch (e) {
    return { ok: false, message: `${addon.name} could not be removed: ${(e as Error).message}`, fix: "Close anything that uses it (a running job) and try again." };
  }
  return { ok: true, message: `${addon.name} is removed.` };
}

export async function hashCopy(from: AsyncIterable<Uint8Array>, to: string, progress?: (n: number) => void): Promise<{ sha256: string; size: number }> {
  const h = createHash("sha256");
  const out = createWriteStream(to);
  let size = 0;
  try {
    for await (const chunk of from) {
      h.update(chunk);
      size += chunk.length;
      progress?.(size);
      if (!out.write(chunk)) await new Promise<void>((r) => out.once("drain", () => r()));
    }
  } finally {
    await new Promise<void>((r, j) => out.end((e?: Error | null) => (e ? j(e) : r())));
  }
  return { sha256: h.digest("hex"), size };
}

/**
 * Unpacks a tar (ustar, GNU long names, pax paths) into `dest`. Every entry must stay inside it:
 * an absolute path or `..` stops the whole unpack, and a link must point inside the folder.
 * Hard links, devices and FIFOs are refused.
 */
export function untarSafe(tar: Uint8Array, dest: string): number {
  const buf = Buffer.from(tar.buffer, tar.byteOffset, tar.byteLength);
  const str = (o: number, n: number) => buf.toString("utf8", o, o + n).replace(/\0.*$/s, "");
  const num = (o: number, n: number) => parseInt(str(o, n).trim() || "0", 8);
  let off = 0, count = 0;
  let longName: string | null = null, longLink: string | null = null;
  let pax: Record<string, string> = {};
  while (off + 512 <= buf.length) {
    if (buf.subarray(off, off + 512).every((b) => b === 0)) break;
    const size = num(off + 124, 12);
    const type = String.fromCharCode(buf[off + 156] || 48);
    const prefix = str(off + 345, 155);
    const name = longName ?? pax.path ?? (prefix ? `${prefix}/${str(off, 100)}` : str(off, 100));
    const link = longLink ?? pax.linkpath ?? str(off + 157, 100);
    const mode = num(off + 100, 8);
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "K") {
      longLink = body.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "x") {
      pax = parsePax(body);
      continue;
    }
    if (type === "g") continue;
    longName = longLink = null;
    pax = {};
    const rel = safeEntryPath(name);
    if (rel === null) {
      if (name.replace(/\\/g, "/").split("/").every((p) => p === "" || p === ".")) continue; // "./"
      throw new Error(`the entry "${name}" would land outside the add-on's folder`);
    }
    const full = join(dest, ...rel.split("/"));
    if (type === "5") {
      mkdirSync(full, { recursive: true });
    } else if (type === "0" || type === "7") {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, body);
      if (process.platform !== "win32") chmodSync(full, (mode & 0o777) | 0o600);
      count++;
    } else if (type === "2") {
      if (!safeLinkTarget(rel, link)) throw new Error(`the link "${name}" points outside the add-on's folder (${link})`);
      mkdirSync(dirname(full), { recursive: true });
      rmSync(full, { force: true });
      symlinkSync(link, full);
      count++;
    } else {
      throw new Error(`the entry "${name}" is of a kind add-ons may not hold (type ${type})`);
    }
  }
  return count;
}

function parsePax(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    const sp = body.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(body.toString("utf8", i, sp), 10);
    if (!(len > 0)) break;
    const rec = body.toString("utf8", sp + 1, i + len - 1);
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/** Writes a .tar.gz of the given entries (ustar): for tests and local packing. */
export function packTarGz(entries: { name: string; content: string | Uint8Array; mode?: number; type?: "file" | "dir" | "symlink"; link?: string }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const h = Buffer.alloc(512);
    const body = e.type === "file" || !e.type ? Buffer.from(e.content) : Buffer.alloc(0);
    h.write(e.name, 0, 100, "utf8");
    h.write(`${(e.mode ?? (e.type === "dir" ? 0o755 : 0o644)).toString(8).padStart(7, "0")}\0`, 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    h.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136);
    h.write("        ", 148);
    h.write(e.type === "dir" ? "5" : e.type === "symlink" ? "2" : "0", 156);
    if (e.link) h.write(e.link, 157, 100, "utf8");
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

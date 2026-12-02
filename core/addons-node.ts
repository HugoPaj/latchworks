// Installs, finds and removes the on-demand add-ons of core/addons.ts (Node: CLI, dev backend,
// MCP server, tests). The desktop app does the same in app/src-tauri/src/addons.rs.
//
// Install: the pinned archive (.tar.gz) is downloaded into a staging folder beside the add-ons
// while its SHA-256 is computed, refused unless hash and size match the pin, unpacked with every
// entry kept inside the folder (links only to targets inside it), its tool.json and program
// checked, and only then moved into place with a rename; a previous copy is put back if that
// fails. Nothing half-installed is ever left where Latchworks looks.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { addonById, addonPlatform, addonSource, addonToolSpecProblem, ADDONS, checkAddonArchive, safeEntryPath, safeLinkTarget, type Addon, type AddonCatalog, type AddonPlatform, type AddonResult, type AddonsReport, type AddonStatus, type AddonToolSpec, ADDON_CATALOG } from "./addons.ts";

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
  source: "addon";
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

/** How to start an installed add-on's program; null when it is not installed (or broken). */
export function addonLaunch(id: string, root = addonsDir()): AddonLaunch | null {
  const addon = addonById(id);
  if (!addon) return null;
  const dir = join(root, id);
  const spec = readSpec(dir);
  if (!spec || addonToolSpecProblem(addon, spec)) return null;
  const program = resolve(dir, spec.program);
  if (!existsSync(program)) return null;
  const fill = (s: string) => s.replaceAll("{dir}", dir.replace(/\\/g, "/"));
  return { program, version: spec.version ?? null, source: "addon", prefixArgs: (spec.args ?? []).map(fill), env: Object.fromEntries(Object.entries(spec.env ?? {}).map(([k, v]) => [k, fill(v)])), paths: "native" };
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
export function listAddons(opts: { root?: string; platform?: AddonPlatform | null; catalog?: AddonCatalog } = {}): AddonStatus[] {
  const root = opts.root ?? addonsDir();
  const platform = opts.platform === undefined ? thisPlatform() : opts.platform;
  const catalog = opts.catalog ?? ADDON_CATALOG;
  return catalog.addons.map((addon) => {
    const src = addonSource(addon.id, platform, catalog);
    const dir = join(root, addon.id);
    const spec = readSpec(dir);
    const launch = addonLaunch(addon.id, root);
    const env = process.env[addon.env];
    const own = ownProgram(addon);
    const using = own?.source === "env" ? own : launch ? { program: launch.program, source: "addon" as const } : own;
    return {
      id: addon.id, name: addon.name, description: addon.description, version: addon.version, license: addon.license, homepage: addon.homepage, capabilities: addon.capabilities,
      platform, available: src.ok, size: src.ok ? src.size : null,
      installed: !!launch, installedVersion: launch ? (spec?.version ?? null) : null, path: dir,
      program: using?.program ?? null, source: using?.source ?? null,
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
  const unpublished = !!platform && addon.archives[platform]?.sha256 === null;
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
    const program = resolve(top, spec!.program);
    if (!existsSync(program) || !statSync(program).isFile()) return { ok: false, message: `The ${addon.name} add-on has no program at ${spec!.program}.`, fix: "Nothing was installed. The archive is incomplete: update Latchworks or report it." };
    if (process.platform !== "win32" && !(statSync(program).mode & 0o111)) chmodSync(program, 0o755);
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

async function hashCopy(from: AsyncIterable<Uint8Array>, to: string, progress?: (n: number) => void): Promise<{ sha256: string; size: number }> {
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

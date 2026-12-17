// Foundry PCells in Node: finds a Python with KLayout's `klayout` module, runs the PCell driver
// (core/pcell-driver.ts) on it, caches what it draws, and keeps a project's cells in its
// `pcells/` folder (core/pcell.ts holds the pure part).
//
// The Python: LATCHWORKS_PYTHON, else the `pcell-runtime` add-on, else a Python on PATH that can
// import klayout. The add-on comes before PATH: a system Python often lacks klayout or has
// another version of it, which would draw other geometry on another computer.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { Pdk } from "./pdk.ts";
import { PCELL_DRIVER_PY } from "./pcell-driver.ts";
import { devicePcell, PCELL_ADDON, PCELL_DIR, PCELL_FILE, pcellFilesOf, pcellRecordNote, pcellRecordOf, pcellRecordProblems, pcellRequest, providePcell, registerPcellEngine, resolvePcell, type PcellEngine, type PcellRecord, type PcellRequest } from "./pcell.ts";
import { foundryGdsBytes } from "./foundry-cells.ts";
import { addonLaunch } from "./addons-node.ts";
import type { LayoutCell } from "./layout-types.ts";

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const cacheRoot = () => resolve(process.env.LATCHWORKS_CACHE ?? join(homedir(), ".cache", "latchworks"));

/** The Python that draws PCells here, with what it is; or why there is none. */
export type PcellRuntime =
  | { ok: true; program: string; prefixArgs: string[]; env: Record<string, string>; source: "env" | "addon" | "path"; python: string; klayout: string }
  | { ok: false; reason: string; tried: string[] };

let found: PcellRuntime | null = null;

/** Forgets the Python found (tests, or after the add-on was installed). */
export function resetPcellRuntime(): void {
  found = null;
  for (const id of engineFor.keys()) registerPcellEngine(id, engineFor.get(id)!);
}

function driverFile(): string {
  const dir = join(cacheRoot(), "pcells");
  const file = join(dir, `driver-${sha256(PCELL_DRIVER_PY).slice(0, 12)}.py`);
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeAtomic(file, PCELL_DRIVER_PY);
  }
  return file;
}

interface DriverReply {
  ok: boolean;
  error?: string;
  python?: string;
  klayout?: string;
  structure?: string;
  bbox?: [number, number, number, number];
  layers?: PcellRecord["layers"];
  pins?: PcellRecord["pins"];
  texts?: PcellRecord["texts"];
}

/** Runs the driver with one request; never throws (a failure is `{ok: false, error}`). */
function runDriver(rt: { program: string; prefixArgs: string[]; env: Record<string, string> }, request: object, timeoutMs = 120_000): DriverReply {
  const res = spawnSync(rt.program, [...rt.prefixArgs, driverFile()], {
    input: JSON.stringify(request),
    encoding: "utf8",
    timeout: timeoutMs,
    env: { ...process.env, ...rt.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8" },
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error) return { ok: false, error: (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? `the PCell took longer than ${timeoutMs / 1000} s` : res.error.message };
  const line = (res.stdout ?? "").trim().split("\n").pop() ?? "";
  try {
    const reply = JSON.parse(line) as DriverReply;
    if (reply && typeof reply === "object" && typeof reply.ok === "boolean") return reply;
  } catch {
    // not JSON: fall through
  }
  const err = (res.stderr ?? "").trim().split("\n").slice(-3).join(" ");
  return { ok: false, error: `the driver gave no answer (exit ${res.status}${err ? `: ${err}` : ""})` };
}

function onPath(names: string[]): string[] {
  const out: string[] = [];
  const exts = process.platform === "win32" ? [".exe", ""] : [""];
  for (const d of (process.env.PATH ?? "").split(delimiter)) {
    if (!d) continue;
    for (const n of names)
      for (const ext of exts) {
        const f = join(d, n + ext);
        try {
          if (statSync(f).isFile() && !out.includes(f)) out.push(f);
        } catch {
          // not here
        }
      }
  }
  return out;
}

/**
 * The Python that draws PCells: LATCHWORKS_PYTHON (a file, used as given: a broken one is
 * reported, not passed over), else the add-on, else the first Python on PATH that imports klayout.
 */
export function findPcellRuntime(): PcellRuntime {
  if (found) return found;
  const tried: string[] = [];
  const probe = (program: string, source: "env" | "addon" | "path", prefixArgs: string[] = [], env: Record<string, string> = {}): PcellRuntime | null => {
    const r = runDriver({ program, prefixArgs, env }, { probe: true }, 30_000);
    if (r.ok && r.klayout) return { ok: true, program, prefixArgs, env, source, python: r.python ?? "", klayout: r.klayout };
    tried.push(`${program}: ${r.error ?? "no klayout"}`);
    return null;
  };
  const forced = process.env.LATCHWORKS_PYTHON;
  if (forced) {
    found = probe(forced, "env") ?? { ok: false, reason: `LATCHWORKS_PYTHON (${forced}) cannot draw PCells: ${tried[0]?.split(": ").slice(1).join(": ")}`, tried };
    return found;
  }
  const addon = addonLaunch(PCELL_ADDON);
  if (addon) {
    const hit = probe(addon.program, "addon", addon.prefixArgs, addon.env);
    if (hit) return (found = hit);
  }
  for (const p of onPath(process.platform === "win32" ? ["python", "python3"] : ["python3", "python"])) {
    const hit = probe(p, "path");
    if (hit) return (found = hit);
  }
  found = { ok: false, reason: "no Python with KLayout's module was found", tried };
  return found;
}

/** Where drawn cells are kept between runs: <cache>/pcells/<pdk>/<runtime>/<device>-<key>.gds and .json. */
export function pcellCacheDir(pdkId: string): string {
  return join(cacheRoot(), "pcells", pdkId);
}

/**
 * The cache folder of the cells this runtime draws. The key leaves the runtime out (a project's
 * cells stay valid on another computer), so the cache is kept per runtime and driver: a cell another
 * KLayout drew is never handed out as this one's.
 */
function runtimeCacheDir(pdkId: string, rt: { program: string; python: string; klayout: string }): string {
  return join(pcellCacheDir(pdkId), sha256(`${rt.program}\n${rt.python}\n${rt.klayout}\n${sha256(PCELL_DRIVER_PY)}`).slice(0, 12));
}

/** What is at `path` itself (a link is not followed); null when nothing is. */
function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Whether a project's pcells/ is a real folder (false when absent); throws `notFolder` when it is a link or a file. */
function pcellsFolder(dir: string, notFolder: () => Error): boolean {
  const st = lstatOrNull(dir);
  if (!st) return false;
  if (!st.isDirectory()) throw notFolder();
  return true;
}

/** Plain files only: a link (which may lead out of the folder) is never read or written through. */
function isPlainFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Writes a file by a temporary one renamed into place (a link at `path` is replaced, never followed). */
function writeAtomic(path: string, data: string | Uint8Array): void {
  // A fresh name, created exclusively: a link already there is never written through.
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, data, { flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** The cache folder of the runtime found here, or null when there is none (tests). */
export function pcellRuntimeCacheDir(pdkId: string): string | null {
  const rt = findPcellRuntime();
  return rt.ok ? runtimeCacheDir(pdkId, rt) : null;
}

function readCached(pdkId: string, file: string): { record: PcellRecord; bytes: Uint8Array } | null {
  if (!PCELL_FILE.test(file)) return null;
  const rt = findPcellRuntime();
  if (!rt.ok) return null;
  const base = join(runtimeCacheDir(pdkId, rt), file.slice(PCELL_DIR.length + 1).replace(/\.gds$/, ""));
  try {
    if (!isPlainFile(`${base}.gds`) || !isPlainFile(`${base}.json`)) return null;
    const bytes = new Uint8Array(readFileSync(`${base}.gds`));
    const record = JSON.parse(readFileSync(`${base}.json`, "utf8"));
    if (pcellRecordProblems(record, sha256(bytes)).length || record.file !== file || record.pdk?.id !== pdkId) return null;
    return { record, bytes };
  } catch {
    return null;
  }
}

/** Draws one cell with the runtime, or reads it from this runtime's cache. */
function drawPcell(pdk: Pdk & { dataDir?: string }, req: PcellRequest): { record: PcellRecord; bytes: Uint8Array } | { error: string; missingRuntime?: boolean } {
  const found = devicePcell(pdk, req.device);
  if (!found) return { error: `the ${pdk.id} package names no PCell for ${req.device}` };
  if (!PCELL_FILE.test(req.file)) return { error: `${req.file} is not a ${PCELL_DIR}/<device>-<key>.gds name` };
  const lib = found.library;
  const tech = pdk.dataDir ? join(pdk.dataDir, "tech") : null;
  const paths = (lib.paths ?? []).map((p) => (tech ? resolve(tech, p) : p));
  if (!tech || !paths.length || !paths.every((p) => existsSync(p))) return { error: `${lib.label ?? req.library} is not installed; run \`npm run setup ${pdk.id}\` (or reinstall the PDK in the app)` };
  const rt = findPcellRuntime();
  if (!rt.ok) return { error: rt.reason, missingRuntime: true };
  const cached = readCached(pdk.id, req.file);
  if (cached) return cached;
  const dir = runtimeCacheDir(pdk.id, rt);
  mkdirSync(dir, { recursive: true });
  const base = join(dir, req.file.slice(PCELL_DIR.length + 1).replace(/\.gds$/, ""));
  const out = `${base}.${process.pid}.gds`;
  try {
    const reply = runDriver(rt, { paths, import: lib.import, init: lib.init ?? "", library: req.library, technology: lib.technology ?? "", cell: req.cell, params: req.params, structure: req.structure, out, env: lib.env ?? {} });
    if (!reply.ok || !reply.bbox || !isPlainFile(out)) return { error: reply.error ?? "the PCell wrote no GDS" };
    const bytes = new Uint8Array(readFileSync(out));
    const record: PcellRecord = {
      format: "latchworks.pcell/1",
      pdk: { id: pdk.id, version: pdk.version },
      device: req.device,
      engine: "klayout-python",
      library: req.library,
      libraryVersion: req.libraryVersion,
      cell: req.cell,
      params: req.params,
      key: req.key,
      file: req.file,
      structure: req.structure,
      sha256: sha256(bytes),
      python: reply.python ?? rt.python,
      klayout: reply.klayout ?? rt.klayout,
      bbox: reply.bbox,
      layers: reply.layers ?? [],
      pins: reply.pins ?? [],
      ...(reply.texts?.length ? { texts: reply.texts } : {}),
    };
    const problems = pcellRecordProblems(record, record.sha256);
    if (problems.length) return { error: `the PCell's answer is unusable: ${problems.join("; ")}` };
    // The record last: a cache entry is used only when both files are there and agree.
    renameSync(out, `${base}.gds`);
    writeAtomic(`${base}.json`, JSON.stringify(record, null, 2) + "\n");
    return { record, bytes };
  } finally {
    rmSync(out, { force: true });
  }
}

const engineFor = new Map<string, PcellEngine>();

/** Lets the generator draw this package's PCell devices here (called by loadPdk for every package that names one). */
export function enablePcells(pdk: Pdk & { dataDir?: string }): void {
  if (!Object.keys(pdk.layout?.pcellLibraries ?? {}).length) return;
  const engine: PcellEngine = (p, req) => drawPcell({ ...p, dataDir: pdk.dataDir }, req);
  engineFor.set(pdk.id, engine);
  registerPcellEngine(pdk.id, engine);
}

/**
 * Reads a project's `pcells/` folder and hands each cell to the generator and the exporter, so the
 * project opens, checks and signs off without Python. Returns notes: a cell drawn by another
 * library version (kept as drawn), a damaged one (left out).
 */
export function readProjectPcells(projectDir: string, pdk: Pdk): string[] {
  const dir = join(projectDir, PCELL_DIR);
  const st = lstatOrNull(dir);
  if (!st) return [];
  if (!st.isDirectory()) return [`${PCELL_DIR}/ is not a folder (a link or a file), so its cells are not used. Make it a folder and regenerate the layout.`];
  const notes: string[] = [];
  for (const name of readdirSync(dir).filter((n) => /^[A-Za-z0-9_]+-[0-9a-f]{12}\.json$/.test(n)).sort()) {
    const json = join(dir, name);
    const gds = join(dir, name.replace(/\.json$/, ".gds"));
    if (!isPlainFile(json)) {
      notes.push(`${PCELL_DIR}/${name} is not a plain file (a link?), so its cell is not used. Regenerate the layout to draw it again.`);
      continue;
    }
    let record: unknown;
    try {
      record = JSON.parse(readFileSync(json, "utf8"));
    } catch {
      notes.push(`${PCELL_DIR}/${name} is not JSON, so its cell is not used. Regenerate the layout to draw it again.`);
      continue;
    }
    if (!isPlainFile(gds)) {
      notes.push(`${PCELL_DIR}/${name} has no GDS beside it. Regenerate the layout to draw it again.`);
      continue;
    }
    const bytes = new Uint8Array(readFileSync(gds));
    const problems = pcellRecordProblems(record, sha256(bytes));
    const rec = record as PcellRecord;
    if (!problems.length && rec.file !== `${PCELL_DIR}/${name.replace(/\.json$/, ".gds")}`) problems.push(`it names the file ${rec.file}`);
    if (!problems.length && rec.pdk.id !== pdk.id) problems.push(`it is a ${rec.pdk.id} cell, and the project uses ${pdk.id}`);
    if (problems.length) {
      notes.push(`${PCELL_DIR}/${name}: ${problems[0]}, so its cell is not used. Regenerate the layout to draw it again.`);
      continue;
    }
    providePcell(pdk.id, rec, bytes);
    const note = pcellRecordNote(pdk, rec);
    if (note) notes.push(note);
  }
  return notes;
}

/**
 * Writes into the project's `pcells/` folder every PCell cell its layouts place that the folder
 * lacks (its GDS and its record), from what this process drew or read. Returns the files written.
 */
export function writeProjectPcells(projectDir: string, pdkId: string, layouts: LayoutCell[]): string[] {
  const files = [...new Set(layouts.flatMap(pcellFilesOf))].filter((f) => PCELL_FILE.test(f));
  const written: string[] = [];
  const dir = join(projectDir, PCELL_DIR);
  // Checked before anything in it is read: a link would be read and written through.
  if (files.length) pcellsFolder(dir, () => new Error(`${PCELL_DIR}/ in ${projectDir} is not a folder (a link or a file). Make it a folder, then save again.`));
  for (const file of files) {
    let record = pcellRecordOf(pdkId, file);
    let bytes = foundryGdsBytes(pdkId, file);
    if (!record || !bytes) {
      // Drawn by another process on this computer (the cache), not in this one's memory.
      const cached = readCached(pdkId, file);
      if (!cached) continue;
      ({ record, bytes } = cached);
    }
    const gds = join(projectDir, file);
    const json = gds.replace(/\.gds$/, ".json");
    const text = JSON.stringify(record, null, 2) + "\n";
    if (isPlainFile(gds) && isPlainFile(json) && sha256(readFileSync(gds)) === record.sha256 && readFileSync(json, "utf8") === text) continue;
    mkdirSync(dir, { recursive: true });
    writeAtomic(gds, bytes);
    writeAtomic(json, text);
    written.push(file);
  }
  return written;
}

/** What the CLI's `pcells` and the MCP `pcells` tool report: the runtime, the package's PCell devices, the project's cells. */
export interface PcellsReport {
  runtime: { found: true; python: string; klayout: string; source: "env" | "addon" | "path"; program: string } | { found: false; reason: string; fix: string };
  devices: { device: string; library: string; cell: string; installed: boolean; libraryVersion: string }[];
  cells: { file: string; device: string; params: PcellRecord["params"]; libraryVersion: string; python: string; klayout: string; note?: string }[];
  notes: string[];
}

export function pcellsReport(pdk: Pdk & { dataDir?: string }, projectDir?: string): PcellsReport {
  const notes = projectDir ? readProjectPcells(projectDir, pdk) : [];
  const devices = Object.entries(pdk.layout?.devices ?? {})
    .filter(([, d]) => d.pcell)
    .map(([device, d]) => {
      const lib = pdk.layout?.pcellLibraries?.[d.pcell!.library];
      const tech = pdk.dataDir ? join(pdk.dataDir, "tech") : null;
      return { device, library: d.pcell!.library, cell: d.pcell!.cell, installed: !!lib && !!tech && lib.paths.every((p) => existsSync(resolve(tech, p))), libraryVersion: lib?.version ?? "" };
    });
  const rt = devices.length ? findPcellRuntime() : null;
  const runtime: PcellsReport["runtime"] = rt?.ok
    ? { found: true, python: rt.python, klayout: rt.klayout, source: rt.source, program: rt.program }
    : { found: false, reason: rt ? rt.reason : `the ${pdk.id} package names no foundry PCells`, fix: rt ? "Install the PCell runtime add-on (Help → Add-ons, or cli addons install pcell-runtime), or set LATCHWORKS_PYTHON to a Python with klayout." : "Nothing to do: its devices are drawn by Latchworks." };
  const cells: PcellsReport["cells"] = [];
  const dir = projectDir ? join(projectDir, PCELL_DIR) : null;
  // Only what readProjectPcells read: a real folder, plain files, cell names.
  if (dir && lstatOrNull(dir)?.isDirectory()) {
    for (const name of readdirSync(dir).filter((n) => PCELL_FILE.test(`${PCELL_DIR}/${n}`) && isPlainFile(join(dir, n))).sort()) {
      const rec = pcellRecordOf(pdk.id, `${PCELL_DIR}/${name}`);
      if (!rec) continue;
      const note = pcellRecordNote(pdk, rec);
      cells.push({ file: rec.file, device: rec.device, params: rec.params, libraryVersion: rec.libraryVersion, python: rec.python, klayout: rec.klayout, ...(note ? { note } : {}) });
    }
  }
  return { runtime, devices, cells, notes };
}

/**
 * What the app asks its backend for (the dev backend's `pcells`; the desktop app has no such
 * command yet): the project folder's cells read first, then each requested cell from memory, the
 * cache or the engine, and each requested file from memory or the cache. Each cell with its GDS as
 * base64; each one that cannot be drawn with why.
 */
export function pcellsForApp(pdk: Pdk & { dataDir?: string }, o: { dir?: string; requests?: { device: string; params: Record<string, number> }[]; files?: string[] }): {
  cells: { record: PcellRecord; gdsBase64: string }[];
  failed: { file: string; error: string; missingRuntime?: boolean }[];
  notes: string[];
} {
  const notes = o.dir ? readProjectPcells(o.dir, pdk) : [];
  const cells = new Map<string, { record: PcellRecord; gdsBase64: string }>();
  const failed: { file: string; error: string; missingRuntime?: boolean }[] = [];
  const give = (record: PcellRecord, bytes: Uint8Array) => cells.set(record.file, { record, gdsBase64: Buffer.from(bytes).toString("base64") });
  for (const r of o.requests ?? []) {
    if (!r || typeof r.device !== "string" || !r.params || typeof r.params !== "object") continue;
    let req: PcellRequest | null = null;
    try {
      req = pcellRequest(pdk, r.device, r.params);
    } catch (e) {
      failed.push({ file: "", error: (e as Error).message });
      continue;
    }
    if (!req) continue;
    const got = resolvePcell(pdk, r.device, r.params);
    const bytes = got && "record" in got ? foundryGdsBytes(pdk.id, got.record.file) : null;
    if (got && "record" in got && bytes) give(got.record, bytes);
    else if (got && "note" in got) failed.push({ file: req.file, error: got.note, ...(got.missingRuntime ? { missingRuntime: true } : {}) });
  }
  for (const file of o.files ?? []) {
    if (typeof file !== "string" || cells.has(file)) continue;
    if (!PCELL_FILE.test(file)) {
      failed.push({ file, error: `${file} is not a ${PCELL_DIR}/<device>-<key>.gds name` });
      continue;
    }
    const record = pcellRecordOf(pdk.id, file);
    const bytes = foundryGdsBytes(pdk.id, file);
    const hit = record && bytes ? { record, bytes } : readCached(pdk.id, file);
    if (hit) give(hit.record, hit.bytes);
    else failed.push({ file, error: `${file} is not in the project's ${PCELL_DIR}/ folder or this computer's cache` });
  }
  return { cells: [...cells.values()], failed, notes };
}

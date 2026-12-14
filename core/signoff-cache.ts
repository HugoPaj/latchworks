// A sign-off deck's result, kept by what went into it (Node only).
//
// A deck run is a pure function of its inputs: the job's files (GDS, schematic, scripts), its
// steps (program, arguments, environment), the PDK's tech folder and the program itself. When
// all of them are the same as for a run that finished, that run's result is the result, and the
// deck is not run again (`SignoffRun.reused`). The key hashes the job's files by content, the
// tech folder by content (each file's hash kept while its size and time stay the same) and the
// program by its path, size, time, version and launch settings. Only runs whose every step ran
// to the end with exit code 0 are kept: a cancelled, timed-out, crashed or missing-program run
// is never reused.
//
// The results live in `<cache>/signoff-runs` (LATCHWORKS_SIGNOFF_CACHE moves the folder, or
// with `0` / `off` turns the cache off), the newest `MAX_ENTRIES` kept.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { cacheRoot } from "./pdk-node.ts";
import type { SignoffJob, SignoffRun } from "./signoff.ts";
import type { ToolLaunch } from "./signoff-tools.ts";

const FORMAT = "latchworks.signoff-cache/1";
const MAX_ENTRIES = 256;

/** The cache folder, or null when LATCHWORKS_SIGNOFF_CACHE turns the cache off. */
export function signoffCacheDir(): string | null {
  const set = process.env.LATCHWORKS_SIGNOFF_CACHE;
  if (set !== undefined && /^(0|off|false|no)$/i.test(set.trim())) return null;
  return set?.trim() ? set.trim() : join(cacheRoot(), "signoff-runs");
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

// Each tech file's hash, kept while its size and modification time are the same.
const fileHashes = new Map<string, { size: number; mtimeMs: number; hash: string }>();

function fileHash(path: string): { size: number; hash: string } | null {
  let st;
  try {
    st = statSync(path);
  } catch {
    return null;
  }
  const memo = fileHashes.get(path);
  if (memo && memo.size === st.size && memo.mtimeMs === st.mtimeMs) return memo;
  const hash = sha256(readFileSync(path));
  const entry = { size: st.size, mtimeMs: st.mtimeMs, hash };
  fileHashes.set(path, entry);
  return entry;
}

/** Every file under the tech folder (links followed), with its content hash, in a fixed order. */
function techDigest(techDir: string): string {
  const lines: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 16) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const p = join(dir, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p, depth + 1);
      else if (st.isFile()) {
        const h = fileHash(p);
        if (h) lines.push(`${relative(techDir, p).replace(/\\/g, "/")} ${h.size} ${h.hash}`);
      }
    }
  };
  walk(techDir, 0);
  return sha256(lines.join("\n"));
}

function programLine(launch: ToolLaunch): string {
  let st: { size: number; mtimeMs: number } | null = null;
  try {
    st = statSync(launch.program);
  } catch {
    /* a program on PATH by name only */
  }
  const env = Object.entries(launch.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify([launch.program, st?.size ?? null, st ? Math.round(st.mtimeMs) : null, launch.version ?? null, launch.source ?? null, launch.prefixArgs ?? [], env, launch.argStyle ?? null, launch.paths ?? null]);
}

/**
 * The key of a job's result: its files, steps and outputs, the tech folder and each step's
 * program. `launches` are the programs the steps would run (one per step, all found).
 */
export function signoffCacheKey(job: SignoffJob, techDir: string, launches: ToolLaunch[]): string {
  const h = createHash("sha256");
  h.update(`${FORMAT}\n${job.check}\n${job.pdkId}\n`);
  for (const f of [...job.files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const bytes = f.base64 !== undefined ? Buffer.from(f.base64, "base64") : Buffer.from(f.text ?? "", "utf8");
    h.update(`file ${f.name} ${bytes.length} ${sha256(bytes)}\n`);
  }
  job.steps.forEach((s, i) => {
    const env = Object.entries(s.env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    h.update(`step ${JSON.stringify([s.tool, s.args, env])}\nprogram ${programLine(launches[i])}\n`);
  });
  h.update(`outputs ${JSON.stringify(job.outputs)}\ntech ${techDigest(techDir)}\n`);
  return h.digest("hex");
}

const entryPath = (dir: string, key: string) => join(dir, `${key}.json.gz`);

/** The kept result of `key`, marked `reused` with the time it ran, or null. */
export function readCachedSignoffRun(dir: string, key: string): SignoffRun | null {
  const p = entryPath(dir, key);
  if (!existsSync(p)) return null;
  try {
    const stored = JSON.parse(gunzipSync(readFileSync(p)).toString("utf8")) as { format: string; key: string; at: string; run: SignoffRun };
    if (stored.format !== FORMAT || stored.key !== key || !stored.run || !Array.isArray(stored.run.steps)) return null;
    const now = new Date();
    try {
      utimesSync(p, now, now); // most recently used: kept longest
    } catch {
      /* read-only cache */
    }
    return { ...stored.run, reused: { at: stored.at } };
  } catch {
    return null;
  }
}

/** Whether a run is a result worth keeping: every step ran to the end with exit code 0 and nothing was stopped. */
export function signoffRunCacheable(job: SignoffJob, run: SignoffRun): boolean {
  if (run.cancelled || run.techMissing || run.reused) return false;
  if (run.steps.length !== job.steps.length) return false;
  return run.steps.every((s) => s.code === 0 && !s.missing && !s.timedOutMin);
}

/** Keeps a finished run under `key` (written whole, then renamed into place), and drops the least recently used past `MAX_ENTRIES`. */
export function writeCachedSignoffRun(dir: string, key: string, run: SignoffRun): void {
  try {
    mkdirSync(dir, { recursive: true });
    const p = entryPath(dir, key);
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, gzipSync(JSON.stringify({ format: FORMAT, key, at: new Date().toISOString(), run })));
    renameSync(tmp, p);
    pruneSignoffCache(dir);
  } catch {
    /* a cache that cannot be written only means the next run runs */
  }
}

function pruneSignoffCache(dir: string, keep = MAX_ENTRIES) {
  const entries = readdirSync(dir)
    .filter((n) => n.endsWith(".json.gz"))
    .map((n) => {
      try {
        return { n, t: statSync(join(dir, n)).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((e): e is { n: string; t: number } => !!e);
  if (entries.length <= keep) return;
  entries.sort((a, b) => b.t - a.t);
  for (const e of entries.slice(keep)) rmSync(join(dir, e.n), { force: true });
}

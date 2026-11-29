// Development stand-in for the Rust backend, so the UI can run in a plain browser.
// Same operations as app/src-tauri, implemented with the Node engine code.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { checkInstalled, startRun, type Run } from "../core/ngspice.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";
import { lastSweepValue, scanRawFile, type PlotInfo } from "../core/rawfile.ts";
import { columnsFrame, failureFrame, resultFrame } from "../core/results-node.ts";
import { EAGER_BYTES } from "../core/wire.ts";

// LATCHWORKS_API_PORT lets several checkouts run their own servers side by side.
const port = Number(process.env.LATCHWORKS_API_PORT ?? 5174);
// LATCHWORKS_EAGER_BYTES lowers the size above which signals are fetched on demand (for tests).
let eagerBytes = Number(process.env.LATCHWORKS_EAGER_BYTES ?? EAGER_BYTES);

/** Returns JSON, or a Uint8Array sent as a binary message. May be asynchronous. */
type Handler = (args: any) => unknown;

/** Runs in progress, by the name the UI gave them. */
const jobs = new Map<string, Run>();
/** Jobs that were told to stop before they had started. */
const stoppedEarly = new Set<string>();
/** Large results kept on disk so their signals can be fetched when they are plotted. */
const results = new Map<number, { dir: string; rawFile: string; plots: PlotInfo[] }>();
let lastResult = 0;
const cleanUp = () => {
  for (const run of jobs.values()) run.cancel();
  for (const r of results.values()) rmSync(r.dir, { recursive: true, force: true });
};
process.on("exit", cleanUp);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));

// ---------- versions of a cell: local snapshots and git history ----------

const historyDir = (dir: string, key: string) => {
  if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new Error("Bad history key");
  return join(dir, ".latchworks", "history", key);
};

function git(dir: string, args: string[]): string | null {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
  return r.status === 0 ? r.stdout : null;
}

function versionHandlers(): Record<string, Handler> {
  return {
    /** Writes a snapshot unless the newest one already has this content; keeps the newest `keep`. */
    snapshot: ({ dir, key, text, keep }) => {
      const folder = historyDir(dir, key);
      mkdirSync(folder, { recursive: true });
      const names = readdirSync(folder).filter((f) => /^\d+\.json$/.test(f)).sort((a, b) => parseInt(a) - parseInt(b));
      const newest = names[names.length - 1];
      if (newest && readFileSync(join(folder, newest), "utf8") === text) return false;
      writeFileSync(join(folder, `${Date.now()}.json`), text);
      for (const old of names.slice(0, Math.max(0, names.length + 1 - keep))) rmSync(join(folder, old));
      return true;
    },
    listVersions: ({ dir, file, key }) => {
      const folder = historyDir(dir, key);
      const snapshots = existsSync(folder)
        ? readdirSync(folder).filter((f) => /^\d+\.json$/.test(f)).map((name) => ({ name, at: parseInt(name) })).sort((a, b) => b.at - a.at)
        : [];
      // One record per commit that touched the file, following renames: header line, then the path it had.
      const log = git(dir, ["log", "--follow", "-n", "60", "--format=%x1e%H%x1f%aI%x1f%an%x1f%s", "--name-only", "--", file]);
      const root = log === null ? null : git(dir, ["rev-parse", "--show-toplevel"]);
      const commits =
        log === null || root === null
          ? null
          : log.split("\x1e").filter((r) => r.trim()).map((record) => {
              const [head, ...rest] = record.split("\n");
              const [sha, at, author, subject] = head.split("\x1f");
              return { sha, at, author, subject, path: rest.find((l) => l.trim())?.trim() ?? "" };
            });
      return { snapshots, commits };
    },
    readVersion: ({ dir, key, snapshot, commit, path }) => {
      if (snapshot) {
        if (!/^\d+\.json$/.test(snapshot)) throw new Error("Bad snapshot name");
        return readFileSync(join(historyDir(dir, key), snapshot), "utf8");
      }
      if (!/^[0-9a-f]{7,40}$/.test(commit) || String(path).startsWith("-") || String(path).includes("..")) throw new Error("Bad version");
      const text = git(dir, ["show", `${commit}:${path}`]);
      if (text === null) throw new Error("Could not read that version from the git history.");
      return text;
    },
    readTextFile: ({ path }) => readFileSync(path, "utf8"),
  };
}

const handlers: Record<string, Handler> = {
  listPdks: () =>
    listPdkIds().map((id) => {
      const { packageDir, dataDir, ...pdk } = loadPdk(id);
      let installed = true;
      try {
        checkInstalled(loadPdk(id));
      } catch {
        installed = false;
      }
      return { pdk, installed };
    }),
  // Results travel as binary messages (core/wire.ts). `job` names the run so it can be
  // watched and stopped while this request is still open.
  simulate: async ({ pdkId, netlist, job }) => {
    let run: Run;
    try {
      run = startRun(netlist, loadPdk(pdkId));
    } catch (e) {
      return failureFrame((e as Error).message, "");
    }
    if (job) jobs.set(job, run);
    if (job && stoppedEarly.delete(job)) run.cancel();
    const end = await run.done;
    if (job) jobs.delete(job);
    let keep = false;
    try {
      if (end.error) return failureFrame(end.error, end.log);
      if (end.timedOut) return failureFrame("The simulation took too long and was stopped", end.log);
      const stopped = end.cancelled;
      if (!stopped && (end.status !== 0 || !existsSync(run.rawFile))) return failureFrame(`ngspice failed (exit code ${end.status})`, end.log);
      // A stopped run keeps what the simulator had written, when that is enough to draw.
      if (stopped && !(existsSync(run.rawFile) && scanRawFile(run.rawFile).some((p) => p.points >= 2))) return failureFrame("Stopped.", end.log, true);
      const id = ++lastResult;
      const out = resultFrame(run.rawFile, { log: end.log, seconds: end.seconds, partial: stopped }, id, eagerBytes);
      if (out.lazy) {
        results.set(id, { dir: run.dir, rawFile: run.rawFile, plots: out.plots });
        keep = true;
      }
      return out.frame;
    } catch (e) {
      return failureFrame((e as Error).message, end.log);
    } finally {
      if (!keep) rmSync(run.dir, { recursive: true, force: true });
    }
  },
  /** Signals of a kept result that were not sent with it. */
  columns: ({ result, plot, vars }) => {
    const r = results.get(result);
    if (!r) throw new Error("That result is no longer available. Simulate again.");
    return columnsFrame(r.rawFile, r.plots, plot, vars);
  },
  /** The UI no longer needs these results. */
  /** For the tests: results above this many bytes are sent in parts; null restores the normal limit. */
  setEagerBytes: ({ bytes }) => {
    eagerBytes = typeof bytes === "number" ? bytes : EAGER_BYTES;
    return null;
  },
  release: ({ results: ids }) => {
    for (const id of ids as number[]) {
      const r = results.get(id);
      if (r) rmSync(r.dir, { recursive: true, force: true });
      results.delete(id);
    }
    return null;
  },
  cancel: ({ jobs: names }) => {
    for (const name of names as string[]) {
      const run = jobs.get(name);
      if (run) run.cancel();
      else {
        // The request to stop can arrive before the run has been set up.
        if (stoppedEarly.size > 256) stoppedEarly.clear();
        stoppedEarly.add(name);
      }
    }
    return null;
  },
  /** How far a running job has got: seconds since it started and, once the simulator writes points, the latest sweep value (time for a transient run). */
  progress: ({ job }) => {
    const run = jobs.get(job);
    if (!run) return null;
    const out: { seconds: number; plot: string | null; value: number | null } = { seconds: (performance.now() - run.started) / 1000, plot: null, value: null };
    try {
      if (existsSync(run.rawFile)) {
        const last = scanRawFile(run.rawFile).at(-1);
        if (last) {
          out.plot = last.name;
          out.value = last.partial ? lastSweepValue(run.rawFile, last) : null;
        }
      }
    } catch {
      // The file is being written; the next poll will read it.
    }
    return out;
  },
  defaultProjectsDir: () => join(homedir(), "Documents", "Latchworks"),
  readProject: ({ dir }) => {
    if (!existsSync(join(dir, "project.json"))) return null;
    const files: Record<string, string> = { "project.json": readFileSync(join(dir, "project.json"), "utf8") };
    const cells = join(dir, "cells");
    if (existsSync(cells)) for (const f of readdirSync(cells)) if (f.endsWith(".json")) files[`cells/${f}`] = readFileSync(join(cells, f), "utf8");
    // Saved spec results, kept next to the drawings.
    const results = join(dir, "results");
    if (existsSync(results)) for (const f of readdirSync(results)) if (f.endsWith(".json")) files[`results/${f}`] = readFileSync(join(results, f), "utf8");
    return files;
  },
  writeProject: ({ dir, files }) => {
    for (const [rel, text] of Object.entries(files as Record<string, string>)) {
      if (rel.includes("..")) throw new Error("Bad path");
      const out = join(dir, rel);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, text);
    }
    return null;
  },
  ...versionHandlers(),
};

createServer((req, res) => {
  const method = req.url?.replace("/api/", "") ?? "";
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    try {
      if (!handlers[method]) throw new Error(`Unknown method ${method}`);
      const out = await handlers[method](body ? JSON.parse(body) : {});
      if (out instanceof Uint8Array) {
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": out.byteLength });
        res.end(out);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out ?? null));
    } catch (e) {
      res.writeHead(500);
      res.end((e as Error).message);
    }
  });
}).listen(port, "127.0.0.1", () => console.log(`dev backend on http://127.0.0.1:${port}`));

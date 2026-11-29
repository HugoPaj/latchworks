// Development stand-in for the Rust backend, so the UI can run in a plain browser.
// Same operations as app/src-tauri, implemented with the Node engine code.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { checkInstalled, runNetlist, SimulationError } from "../core/ngspice.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";

// LATCHWORKS_API_PORT lets several checkouts run their own servers side by side.
const port = Number(process.env.LATCHWORKS_API_PORT ?? 5174);

type Handler = (args: any) => unknown;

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
  simulate: ({ pdkId, netlist }) => {
    try {
      const r = runNetlist(netlist, loadPdk(pdkId));
      return {
        ok: true,
        seconds: r.seconds,
        log: r.log,
        plots: r.plots.map((p) => ({ name: p.name, vars: p.variables, data: p.data.map((d) => Array.from(d)), ...(p.imag ? { imag: p.imag.map((d) => Array.from(d)) } : {}) })),
      };
    } catch (e) {
      if (e instanceof SimulationError) return { ok: false, message: e.message, log: e.log };
      return { ok: false, message: (e as Error).message, log: "" };
    }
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
  req.on("end", () => {
    try {
      if (!handlers[method]) throw new Error(`Unknown method ${method}`);
      const out = handlers[method](body ? JSON.parse(body) : {});
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out ?? null));
    } catch (e) {
      res.writeHead(500);
      res.end((e as Error).message);
    }
  });
}).listen(port, "127.0.0.1", () => console.log(`dev backend on http://127.0.0.1:${port}`));

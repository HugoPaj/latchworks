// Development stand-in for the Rust backend, so the UI can run in a plain browser.
// Same operations as app/src-tauri, implemented with the Node engine code.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { checkInstalled, runNetlist, SimulationError } from "../core/ngspice.ts";
import { listPdkIds, loadPdk } from "../core/pdk-node.ts";

// LATCHWORKS_API_PORT lets several checkouts run their own servers side by side.
const port = Number(process.env.LATCHWORKS_API_PORT ?? 5174);

type Handler = (args: any) => unknown;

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

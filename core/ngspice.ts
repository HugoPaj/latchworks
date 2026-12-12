// Runs ngspice headless: one throwaway folder per run holding the netlist and a
// generated .spiceinit, so no user or system init file can leak in.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildInit, buildNetlist, xspiceCodeModels, type Circuit, type NetlistOptions } from "./netlist.ts";
import { cacheRoot, modelsDir, platformKey, pluginPath, resourcesRoot, type LoadedPdk } from "./pdk-node.ts";
import { parseRaw, type Plot } from "./rawfile.ts";

export const NGSPICE_VERSION = "47";
/** A run is stopped after this long. Large circuits legitimately take many minutes. */
export const RUN_LIMIT_SECONDS = 3600;

export function findNgspice(): string {
  if (process.env.LATCHWORKS_NGSPICE) return process.env.LATCHWORKS_NGSPICE;
  const res = resourcesRoot();
  if (res) {
    const exe = join(res, "ngspice", "bin", process.platform === "win32" ? "ngspice_con.exe" : "ngspice");
    if (existsSync(exe)) return exe;
    throw new Error(`The bundled ngspice is missing from ${join(res, "ngspice", "bin")}. Reinstall Latchworks, or set LATCHWORKS_NGSPICE to an ngspice ${NGSPICE_VERSION} executable.`);
  }
  const dir = join(cacheRoot(), "engines", `ngspice-${NGSPICE_VERSION}-${platformKey()}`);
  const candidates = [join(dir, "bin", "ngspice_con.exe"), join(dir, "bin", "ngspice")];
  const found = candidates.find(existsSync);
  if (found) return found;
  throw new Error(`ngspice ${NGSPICE_VERSION} is not installed in ${dir}. Run: npm run setup`);
}

/**
 * Paths of the XSPICE code model libraries `netlist` needs, beside the ngspice in use
 * (`<bin>/../lib/ngspice`, as ngspice installs them and the app bundles `digital.cm`). Throws
 * a SimulationError naming the missing file and what to do when one is not there.
 */
export function codeModelPaths(netlist: string, exe = findNgspice()): string[] {
  const dir = join(dirname(exe), "..", "lib", "ngspice");
  return xspiceCodeModels(netlist).map((name) => {
    const file = join(dir, name);
    if (existsSync(file)) return file;
    const fix = process.env.LATCHWORKS_NGSPICE ? "Point LATCHWORKS_NGSPICE at an ngspice installed with its code models" : resourcesRoot() ? "Reinstall Latchworks to restore it" : "Run: npm run setup (after removing the ngspice folder from the engines cache)";
    throw new SimulationError(`The circuit uses XSPICE digital models (a hardened macro's XSPICE view) and ngspice's ${name} is not in ${dir}. ${fix}.`, "", netlist);
  });
}

export interface SimResult {
  plots: Plot[];
  netlist: string;
  log: string;
  seconds: number;
}

export class SimulationError extends Error {
  log: string;
  netlist: string;
  constructor(message: string, log: string, netlist: string) {
    super(message);
    this.log = log;
    this.netlist = netlist;
  }
}

export function checkInstalled(pdk: LoadedPdk): void {
  const fix = resourcesRoot() ? "Reinstall Latchworks to restore the bundled PDK files." : `Run: npm run setup -- ${pdk.id}`;
  if (!existsSync(join(pdk.dataDir, "models"))) {
    throw new Error(`Model files for ${pdk.manifest.name} are not installed in ${pdk.dataDir}. ${fix}`);
  }
  for (const plugin of pdk.simulator.ngspice.plugins) {
    if (!existsSync(pluginPath(pdk, plugin))) {
      throw new Error(`Simulator plug-in "${plugin.id}" for ${pdk.manifest.name} is not built for ${platformKey()}. ${fix}`);
    }
  }
}

export function simulate(circuit: Circuit, pdk: LoadedPdk, opts: NetlistOptions & { keepDir?: boolean } = {}): SimResult {
  const netlist = buildNetlist(circuit, pdk, { ...opts, modelsDir: modelsDir(pdk) });
  return runNetlist(netlist, pdk, opts);
}

/** Runs a finished netlist; any "{models}" placeholder is filled in. */
export function runNetlist(source: string, pdk: LoadedPdk, opts: { keepDir?: boolean } = {}): SimResult {
  checkInstalled(pdk);
  const netlist = source.replaceAll("{models}", modelsDir(pdk));
  const dir = mkdtempSync(join(tmpdir(), "latchworks-run-"));
  try {
    writeFileSync(join(dir, "circuit.cir"), netlist);
    writeFileSync(join(dir, ".spiceinit"), buildInit(pdk, pdk.simulator.ngspice.plugins.map((p) => pluginPath(pdk, p)), codeModelPaths(netlist)));
    // Our own empty system init file: the stock one loads code models we do not ship.
    writeFileSync(join(dir, "spinit"), "* latchworks\n");
    const started = performance.now();
    const proc = spawnSync(findNgspice(), ["-b", "-r", "out.raw", "-o", "out.log", "circuit.cir"], {
      cwd: dir,
      env: { ...process.env, SPICE_SCRIPTS: dir },
      encoding: "utf8",
      timeout: RUN_LIMIT_SECONDS * 1000,
      windowsHide: true,
    });
    const seconds = (performance.now() - started) / 1000;
    const logFile = join(dir, "out.log");
    const log = (existsSync(logFile) ? readFileSync(logFile, "utf8") : "") + (proc.stdout ?? "") + (proc.stderr ?? "");
    if (proc.error) throw new SimulationError(`Could not start ngspice: ${proc.error.message}`, log, netlist);
    const rawFile = join(dir, "out.raw");
    if (proc.status !== 0 || !existsSync(rawFile)) {
      throw new SimulationError(`ngspice failed (exit code ${proc.status})`, log, netlist);
    }
    return { plots: parseRaw(readFileSync(rawFile)), netlist, log, seconds };
  } finally {
    if (!opts.keepDir) rmSync(dir, { recursive: true, force: true });
  }
}

/** A run that can be watched and stopped. The folder is the caller's to remove. */
export interface Run {
  dir: string;
  rawFile: string;
  netlist: string;
  /** `performance.now()` when the simulator was started. */
  started: number;
  /** Stops the simulator; `done` then resolves with `cancelled` set. */
  cancel(): void;
  done: Promise<{ status: number | null; cancelled: boolean; timedOut: boolean; log: string; seconds: number; error?: string }>;
}

/**
 * Starts ngspice without waiting for it. The result file grows while the simulator works,
 * so progress can be read from it and a stopped run still leaves what was calculated.
 */
export function startRun(source: string, pdk: LoadedPdk): Run {
  checkInstalled(pdk);
  const netlist = source.replaceAll("{models}", modelsDir(pdk));
  const codeModels = codeModelPaths(netlist);
  const dir = mkdtempSync(join(tmpdir(), "latchworks-run-"));
  writeFileSync(join(dir, "circuit.cir"), netlist);
  writeFileSync(join(dir, ".spiceinit"), buildInit(pdk, pdk.simulator.ngspice.plugins.map((p) => pluginPath(pdk, p)), codeModels));
  writeFileSync(join(dir, "spinit"), "* latchworks\n");
  const started = performance.now();
  let cancelled = false;
  let timedOut = false;
  const child = spawn(findNgspice(), ["-b", "-r", "out.raw", "-o", "out.log", "circuit.cir"], {
    cwd: dir,
    env: { ...process.env, SPICE_SCRIPTS: dir },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  child.stdout?.on("data", (d) => (output += d));
  child.stderr?.on("data", (d) => (output += d));
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, RUN_LIMIT_SECONDS * 1000);
  const done = new Promise<Awaited<Run["done"]>>((resolve) => {
    let settled = false;
    const finish = (status: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const logFile = join(dir, "out.log");
      const log = (existsSync(logFile) ? readFileSync(logFile, "utf8") : "") + output;
      resolve({ status, cancelled, timedOut, log, seconds: (performance.now() - started) / 1000, error });
    };
    child.on("error", (e) => finish(null, `Could not start ngspice: ${e.message}`));
    child.on("close", (code) => finish(code));
  });
  return {
    dir,
    rawFile: join(dir, "out.raw"),
    netlist,
    started,
    cancel: () => {
      cancelled = true;
      child.kill();
    },
    done,
  };
}

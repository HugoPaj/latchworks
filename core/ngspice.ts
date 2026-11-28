// Runs ngspice headless: one throwaway folder per run holding the netlist and a
// generated .spiceinit, so no user or system init file can leak in.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInit, buildNetlist, type Circuit, type NetlistOptions } from "./netlist.ts";
import { cacheRoot, modelsDir, platformKey, pluginPath, type LoadedPdk } from "./pdk-node.ts";
import { parseRaw, type Plot } from "./rawfile.ts";

export const NGSPICE_VERSION = "47";
/** A run is stopped after this long. Large circuits legitimately take many minutes. */
export const RUN_LIMIT_SECONDS = 3600;

export function findNgspice(): string {
  if (process.env.LATCHWORKS_NGSPICE) return process.env.LATCHWORKS_NGSPICE;
  const dir = join(cacheRoot(), "engines", `ngspice-${NGSPICE_VERSION}-${platformKey()}`);
  const candidates = [join(dir, "bin", "ngspice_con.exe"), join(dir, "bin", "ngspice")];
  const found = candidates.find(existsSync);
  if (found) return found;
  throw new Error(`ngspice ${NGSPICE_VERSION} is not installed in ${dir}. Run: npm run setup`);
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
  if (!existsSync(join(pdk.dataDir, "models"))) {
    throw new Error(`Model files for ${pdk.manifest.name} are not installed. Run: npm run setup -- ${pdk.id}`);
  }
  for (const plugin of pdk.simulator.ngspice.plugins) {
    if (!existsSync(pluginPath(pdk, plugin))) {
      throw new Error(`Simulator plug-in "${plugin.id}" for ${pdk.manifest.name} is not built for ${platformKey()}. Run: npm run setup -- ${pdk.id}`);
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
    writeFileSync(join(dir, ".spiceinit"), buildInit(pdk, pdk.simulator.ngspice.plugins.map((p) => pluginPath(pdk, p))));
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

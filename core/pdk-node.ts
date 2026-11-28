// Node-only: locating and loading PDK packages and their installed data.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Pdk, PdkPlugin } from "./pdk.ts";

export interface LoadedPdk extends Pdk {
  /** Folder holding pdk.json. */
  packageDir: string;
  /** Folder holding the fetched model files and compiled plug-ins. */
  dataDir: string;
}

export function cacheRoot(): string {
  return resolve(process.env.LATCHWORKS_CACHE ?? join(homedir(), ".cache", "latchworks"));
}

export function platformKey(): string {
  return `${process.platform}-${process.arch}`;
}

export function pdksDir(): string {
  return resolve(import.meta.dirname, "..", "pdks");
}

export function listPdkIds(): string[] {
  return ["sky130", "gf180mcu", "ihp-sg13g2"].filter((d) => existsSync(join(pdksDir(), d, "pdk.json")));
}

export function loadPdk(id: string): LoadedPdk {
  const packageDir = join(pdksDir(), id);
  const file = join(packageDir, "pdk.json");
  if (!existsSync(file)) throw new Error(`No PDK package named "${id}" (looked for ${file})`);
  const pdk = JSON.parse(readFileSync(file, "utf8")) as Pdk;
  if (pdk.id !== id) throw new Error(`PDK package folder "${id}" declares id "${pdk.id}"`);
  return { ...pdk, packageDir, dataDir: join(cacheRoot(), "pdks", pdk.id, pdk.version) };
}

export function modelsDir(pdk: LoadedPdk): string {
  return join(pdk.dataDir, "models").replace(/\\/g, "/");
}

export function pluginPath(pdk: LoadedPdk, plugin: PdkPlugin): string {
  return join(pdk.dataDir, "plugins", platformKey(), `${plugin.id}.osdi`);
}

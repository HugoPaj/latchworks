// PDK package: types and loader. See docs/pdk-package-format.md.
// Nothing outside a package may name a specific PDK, device or model file.

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface PdkParam {
  label: string;
  unit: string;
  default: number;
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
}

export interface PdkDevice {
  id: string;
  kind: "nmos" | "pmos";
  label: string;
  description: string;
  /** Supply domain this device belongs to; key of Pdk.supplies. */
  supply: string;
  pins: { name: string; role: "drain" | "gate" | "source" | "bulk" }[];
  params: Record<string, PdkParam>;
  /** SPICE line template. {name}, {pin.<pin>}, or {<expression over params>}. */
  spice: string;
  ratings: { vgsMax: number; vdsMax: number };
}

export interface PdkPlugin {
  id: string;
  kind: "osdi";
  /** Path below the package's src dir, compiled per platform by the setup tool. */
  source: string;
  compilerArgs: string[];
}

export interface PdkSource {
  type: "tar.zst" | "files";
  url?: string;
  baseUrl?: string;
  files?: string[];
  include?: string[];
  dest: string;
}

export interface Pdk {
  format: string;
  id: string;
  version: string;
  manifest: {
    name: string;
    foundry: string;
    node: string;
    licence: string;
    upstream: string;
    summary: string;
    goodFor: string[];
    tapeout: { possible: boolean; note: string; shuttles: { name: string; url: string }[] };
  };
  supplies: Record<string, { label: string; nominal: number; max: number }>;
  defaultSupply: string;
  /** Which device a generic "nmos"/"pmos" resolves to. */
  defaultDevices: Record<string, string>;
  devices: PdkDevice[];
  simulator: {
    ngspice: {
      minVersion: number;
      /** Commands run before the netlist is parsed (written to .spiceinit). */
      init: string[];
      plugins: PdkPlugin[];
      corners: Record<string, { label: string; lines: string[] }>;
      defaultCorner: string;
      temperature: { default: number; min: number; max: number };
    };
  };
  rules: {
    bulk: Record<string, { mustConnectTo: "ground" | "supply"; fix: string }>;
  };
  sources: PdkSource[];
}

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

export function loadPdk(id: string): LoadedPdk {
  const packageDir = join(pdksDir(), id);
  const file = join(packageDir, "pdk.json");
  if (!existsSync(file)) throw new Error(`No PDK package named "${id}" (looked for ${file})`);
  const pdk = JSON.parse(readFileSync(file, "utf8")) as Pdk;
  if (pdk.id !== id) throw new Error(`PDK package folder "${id}" declares id "${pdk.id}"`);
  return { ...pdk, packageDir, dataDir: join(cacheRoot(), "pdks", pdk.id, pdk.version) };
}

export function findDevice(pdk: Pdk, ref: string): PdkDevice {
  const id = pdk.defaultDevices[ref] ?? ref;
  const dev = pdk.devices.find((d) => d.id === id);
  if (!dev) throw new Error(`PDK "${pdk.id}" has no device "${ref}"`);
  return dev;
}

export function pluginPath(pdk: LoadedPdk, plugin: PdkPlugin): string {
  return join(pdk.dataDir, "plugins", platformKey(), `${plugin.id}.osdi`);
}

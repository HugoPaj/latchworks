// Measures each transistor's and resistor's noise from the PDK's own models (core/noise-measure.ts)
// and keeps it in the package: `"noise": { "kind", …, "measured" }` in pdks/<id>/pdk.json, for
// phase noise from a transient (core/device-noise.ts). A device the models cannot simulate, or
// whose noise cannot be fitted, gets none: a transistor then gets a generic long-channel estimate
// and a resistor no noise, and the phase-noise result says so.
//
//   node tools/measure-noise.ts [pdk-id ...] [--write] [--json]
//
// Without --write it only reports (and exits 1 when a stored value no longer matches a fresh run).

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { measureDeviceNoise, type NoiseResult } from "../core/noise-measure.ts";
import { loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import type { PdkDeviceNoise } from "../core/pdk.ts";

export interface NoiseReport {
  pdk: string;
  results: (NoiseResult & { stored: PdkDeviceNoise | null })[];
  errors: { device: string; message: string }[];
}

const NOISY = new Set(["nmos", "pmos", "npn", "pnp", "resistor"]);

/** Measures every transistor and resistor of the package. */
export async function measurePdkNoise(pdk: LoadedPdk, only?: string[]): Promise<NoiseReport> {
  const report: NoiseReport = { pdk: pdk.id, results: [], errors: [] };
  for (const dev of pdk.devices) {
    if (!NOISY.has(dev.kind) || (only?.length && !only.includes(dev.id))) continue;
    try {
      report.results.push({ ...(await measureDeviceNoise(pdk, dev.id)), stored: dev.noise ?? null });
    } catch (e) {
      report.errors.push({ device: dev.id, message: (e as Error).message.split("\n")[0] });
    }
  }
  return report;
}

/** The numbers of a noise entry, for comparing a stored one with a fresh run. */
const numbers = (n: PdkDeviceNoise | null): number[] => (n ? JSON.stringify({ ...n, measured: "" }).match(/-?\d+(\.\d+)?(e[-+]?\d+)?/g)!.map(Number) : []);

/** True when a stored entry is what a fresh run gives (every number within 2 %). */
export const storedNoiseMatches = (report: NoiseReport) =>
  report.results.every((r) => {
    const a = numbers(r.noise), b = numbers(r.stored);
    return a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= 0.02 * Math.max(Math.abs(v), Math.abs(b[i])) + 1e-30);
  });

/**
 * The package text with each measured entry written in the device, on one line after its "kind"
 * (and after the "mismatch" line tools/measure-avt.ts keeps right under "kind").
 */
export function writeNoise(text: string, report: NoiseReport): string {
  let out = text;
  for (const r of report.results) {
    const idAt = out.indexOf(`"id": ${JSON.stringify(r.device)},`);
    if (idAt < 0) continue;
    const kindAt = out.indexOf(`"kind": `, idAt);
    const indent = out.slice(out.lastIndexOf("\n", kindAt) + 1, kindAt);
    // Take out an entry already there (anywhere in this device).
    const nextId = out.indexOf(`"id": `, idAt + 1);
    const existing = out.indexOf(`\n${indent}"noise": `, idAt);
    if (existing >= 0 && (nextId < 0 || existing < nextId)) out = out.slice(0, existing + 1) + out.slice(out.indexOf("\n", existing + 1) + 1);
    let lineEnd = out.indexOf("\n", kindAt);
    if (out.startsWith(`${indent}"mismatch": `, lineEnd + 1)) lineEnd = out.indexOf("\n", lineEnd + 1);
    if (r.noise) out = out.slice(0, lineEnd + 1) + `${indent}"noise": ${JSON.stringify(r.noise)},\n` + out.slice(lineEnd + 1);
  }
  return out;
}

export function printNoiseReport(report: NoiseReport) {
  for (const r of report.results) {
    const n = r.noise;
    const what = !n ? "—" : n.kind === "mos" ? `${n.lengths.length} lengths${n.ef !== undefined ? `, 1/f exponent ${n.ef}` : ", no 1/f"}` : n.kind === "bjt" ? (n.flicker ? `base 1/f kf ${n.flicker.kf} af ${n.flicker.af} ef ${n.flicker.ef}` : "shot noise only") : `rsh ${n.resistance.rsh} Ω/sq, rc ${n.resistance.rc} Ω·µm, dw ${n.resistance.dw} µm`;
    console.log(`${report.pdk} ${r.device.padEnd(24)} ${what}: ${r.quality}`);
  }
  for (const e of report.errors) console.log(`${report.pdk} ${e.device.padEnd(24)} could not be measured: ${e.message}`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const json = args.includes("--json");
  const ids = args.filter((a) => !a.startsWith("--"));
  let stale = false;
  for (const id of ids.length ? ids : ["sky130", "gf180mcu", "ihp-sg13g2"]) {
    let pdk: LoadedPdk;
    try {
      pdk = loadPdk(id);
    } catch (e) {
      console.error(`${id}: ${(e as Error).message}`);
      process.exit(2);
    }
    const report = await measurePdkNoise(pdk);
    if (json) console.log(JSON.stringify(report));
    else printNoiseReport(report);
    if (write) {
      const file = join(pdk.packageDir, "pdk.json");
      const before = readFileSync(file, "utf8");
      const after = writeNoise(before, report);
      JSON.parse(after);
      if (after !== before) {
        writeFileSync(file, after);
        console.log(`${id}: wrote the measured noise into ${file}`);
      }
    } else if (!storedNoiseMatches(report)) {
      stale = true;
      console.log(`${id}: the stored noise differs from this run. Run node tools/measure-noise.ts ${id} --write to update it.`);
    }
  }
  process.exit(stale ? 1 : 0);
}

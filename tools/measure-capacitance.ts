// Measures each capacitor's capacitance against its size from the PDK's own models
// (core/capacitance-measure.ts) and keeps it in the package: `"capacitance": { "areaFfPerUm2",
// "perimFfPerUm", …, "measured" }` in pdks/<id>/pdk.json, for sizing a capacitor to a value
// (core/passive-size.ts). A device whose capacitance does not fit the area and perimeter model
// gets none, and sizing it to a value is refused with why.
//
//   node tools/measure-capacitance.ts [pdk-id ...] [--write] [--json]
//
// Without --write it only reports (and exits 1 when a stored value no longer matches a fresh run).

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { measureDeviceCapacitance, type CapacitanceResult } from "../core/capacitance-measure.ts";
import { loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import type { PdkCapacitance } from "../core/pdk.ts";

export interface CapacitanceReport {
  pdk: string;
  results: (CapacitanceResult & { stored: PdkCapacitance | null })[];
  errors: { device: string; message: string }[];
}

/** Measures every capacitor of the package. */
export async function measurePdkCapacitance(pdk: LoadedPdk, only?: string[]): Promise<CapacitanceReport> {
  const report: CapacitanceReport = { pdk: pdk.id, results: [], errors: [] };
  for (const dev of pdk.devices) {
    if (dev.kind !== "capacitor" || (only?.length && !only.includes(dev.id))) continue;
    try {
      report.results.push({ ...(await measureDeviceCapacitance(pdk, dev.id)), stored: dev.capacitance ?? null });
    } catch (e) {
      report.errors.push({ device: dev.id, message: (e as Error).message.split("\n")[0] });
    }
  }
  return report;
}

const numbers = (c: PdkCapacitance | null): number[] => (c ? JSON.stringify({ ...c, measured: "" }).match(/-?\d+(\.\d+)?(e[-+]?\d+)?/g)!.map(Number) : []);

/** True when every stored entry is what a fresh run gives (every number within 2 %). */
export const storedCapacitanceMatches = (report: CapacitanceReport) =>
  report.results.every((r) => {
    const a = numbers(r.capacitance), b = numbers(r.stored);
    return a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= 0.02 * Math.max(Math.abs(v), Math.abs(b[i])) + 1e-12);
  });

/**
 * The package text with each measured entry written in the device, on one line right after its
 * "kind" line. Only that line is added or replaced: the rest of the hand-formatted file stays.
 */
export function writeCapacitance(text: string, report: CapacitanceReport): string {
  let out = text;
  for (const r of report.results) {
    const idAt = out.indexOf(`"id": ${JSON.stringify(r.device)},`);
    if (idAt < 0) continue;
    const kindAt = out.indexOf(`"kind": `, idAt);
    const indent = out.slice(out.lastIndexOf("\n", kindAt) + 1, kindAt);
    const nextId = out.indexOf(`"id": `, idAt + 1);
    const existing = out.indexOf(`\n${indent}"capacitance": `, idAt);
    if (existing >= 0 && (nextId < 0 || existing < nextId)) out = out.slice(0, existing + 1) + out.slice(out.indexOf("\n", existing + 1) + 1);
    const lineEnd = out.indexOf("\n", kindAt);
    if (r.capacitance) out = out.slice(0, lineEnd + 1) + `${indent}"capacitance": ${JSON.stringify(r.capacitance)},\n` + out.slice(lineEnd + 1);
  }
  return out;
}

export function printCapacitanceReport(report: CapacitanceReport) {
  for (const r of report.results) {
    const c = r.capacitance;
    const what = c ? `${c.areaFfPerUm2} fF/µm² + ${c.perimFfPerUm} fF/µm${c.fixedFf ? ` + ${c.fixedFf} fF` : ""}${c.tuning ? " (bias-dependent)" : ""}` : "—";
    console.log(`${report.pdk} ${r.device.padEnd(28)} ${what}: ${r.quality}`);
  }
  for (const e of report.errors) console.log(`${report.pdk} ${e.device.padEnd(28)} could not be measured: ${e.message}`);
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
    const report = await measurePdkCapacitance(pdk);
    if (json) console.log(JSON.stringify(report));
    else printCapacitanceReport(report);
    if (write) {
      const file = join(pdk.packageDir, "pdk.json");
      const before = readFileSync(file, "utf8");
      const after = writeCapacitance(before, report);
      JSON.parse(after);
      if (after !== before) {
        writeFileSync(file, after);
        console.log(`${id}: wrote the measured capacitance into ${file}`);
      }
    } else if (!storedCapacitanceMatches(report)) {
      stale = true;
      console.log(`${id}: the stored capacitance differs from this run. Run node tools/measure-capacitance.ts ${id} --write to update it.`);
    }
  }
  process.exit(stale ? 1 : 0);
}

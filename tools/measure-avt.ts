// Measures each transistor's Pelgrom AVt from the PDK's own mismatch models
// (core/mismatch-avt.ts) and keeps it in the package: `"mismatch": { "avt", "measured" }` in
// pdks/<id>/pdk.json. A device whose models carry no mismatch, or whose σ does not scale as
// 1/√(W·L), gets no value: the mismatch analysis then uses the oxide estimate and says so.
//
//   node tools/measure-avt.ts [pdk-id ...] [--write] [--json]
//
// Without --write it only reports (and exits 1 when a stored value no longer matches a fresh
// run). tools/setup.ts runs it with --write after installing the models.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { measureAvt, PELGROM_TOLERANCE, type AvtResult } from "../core/mismatch-avt.ts";
import { loadPdk, type LoadedPdk } from "../core/pdk-node.ts";

/** A stored value counts as matching a fresh run within this share. */
export const AVT_MATCH = 0.1;

export interface AvtReport {
  pdk: string;
  results: (AvtResult & { stored: number | null; keep: boolean; why: string })[];
  errors: { device: string; message: string }[];
}

const range = (r: AvtResult) => {
  const v = r.sizes.map((s) => s.avt);
  return `${Math.min(...v).toFixed(2)}–${Math.max(...v).toFixed(2)} mV·µm across the sizes`;
};

/** Measures every transistor of the package (`seed`: another draw of the same statistics). */
export async function measurePdk(pdk: LoadedPdk, opts: { seed?: number } = {}): Promise<AvtReport> {
  const report: AvtReport = { pdk: pdk.id, results: [], errors: [] };
  for (const dev of pdk.devices) {
    if (dev.kind !== "nmos" && dev.kind !== "pmos") continue;
    try {
      const r = await measureAvt(pdk, dev.id, opts);
      const keep = r.avt !== null && r.pelgrom;
      const why = r.avt === null ? "the models give every copy the same threshold: no device mismatch in them" : !r.pelgrom ? `σ does not scale as 1/√(W·L) (${range(r)}, more than ${PELGROM_TOLERANCE * 100} % apart)` : range(r);
      report.results.push({ ...r, stored: dev.mismatch?.avt ?? null, keep, why });
    } catch (e) {
      report.errors.push({ device: dev.id, message: (e as Error).message });
    }
  }
  return report;
}

/** The package text with each kept AVt written (and values that should not be there removed). */
export function writeAvt(text: string, report: AvtReport): string {
  let out = text;
  for (const r of report.results) {
    const idAt = out.indexOf(`"id": ${JSON.stringify(r.device)},`);
    if (idAt < 0) continue;
    const kindAt = out.indexOf(`"kind": `, idAt);
    const lineEnd = out.indexOf("\n", kindAt);
    const indent = out.slice(out.lastIndexOf("\n", kindAt) + 1, kindAt);
    const after = out.slice(lineEnd + 1);
    const existing = after.startsWith(`${indent}"mismatch": `) ? after.indexOf("\n") + 1 : 0;
    const line = r.keep ? `${indent}"mismatch": ${JSON.stringify({ avt: r.avt, measured: `${r.measured}; ${range(r)}` })},\n` : "";
    out = out.slice(0, lineEnd + 1) + line + after.slice(existing);
  }
  return out;
}

export function printReport(report: AvtReport) {
  for (const r of report.results) {
    const stored = r.stored === null ? "none stored" : `stored ${r.stored}`;
    console.log(`${report.pdk} ${r.device.padEnd(22)} ${r.avt === null ? "—" : `${r.avt} mV·µm`.padEnd(12)} ${r.keep ? "kept" : "not kept"}: ${r.why} (${stored})`);
  }
  for (const e of report.errors) console.log(`${report.pdk} ${e.device.padEnd(22)} could not be measured: ${e.message}`);
}

/** True when the stored values are what a fresh run gives (within AVT_MATCH). */
export const storedMatches = (report: AvtReport) =>
  report.results.every((r) => (r.keep ? r.stored !== null && Math.abs(r.stored - r.avt!) <= AVT_MATCH * r.avt! : r.stored === null));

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
    const report = await measurePdk(pdk);
    if (json) console.log(JSON.stringify(report));
    else printReport(report);
    if (write) {
      const file = join(pdk.packageDir, "pdk.json");
      const before = readFileSync(file, "utf8");
      const after = writeAvt(before, report);
      JSON.parse(after);
      if (after !== before) {
        writeFileSync(file, after);
        console.log(`${id}: wrote the measured AVt into ${file}`);
      }
    } else if (!storedMatches(report)) {
      stale = true;
      console.log(`${id}: the stored AVt differs from this run. Run node tools/measure-avt.ts ${id} --write to update it.`);
    }
  }
  process.exit(stale ? 1 : 0);
}

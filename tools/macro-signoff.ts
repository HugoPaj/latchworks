// Signs off a saved hardened macro (`macros/<cell>/`) on its own with the package's foundry decks:
// its GDS exactly as saved, LVS against the standard-cell netlist and the macro's powered CDL
// (`macroSignoffInput`), and the result recorded beside it (`signoff.json`, valid while the macro
// keeps its content hash). Shared by `cli signoff --macro`, MCP `signoff_macro` and
// `harden_digital_block` with `signoff`.

import { macroSignoffInput, writeMacroSignoff } from "../core/digital-macro-node.ts";
import { macroLvsChecks, macroSignoffChecks, macroSignoffRecordOf } from "../core/macro-signoff.ts";
import { runSignoffJobs } from "../core/physical-tools.ts";
import { techDir, type LoadedPdk } from "../core/pdk-node.ts";
import { buildSignoffJob, readSignoffRun, type SignoffReport } from "../core/signoff.ts";

export interface MacroSignoffResult {
  cell: string;
  /** The files no longer have the manifest's hash: the result is not recorded. */
  stale: boolean;
  reports: SignoffReport[];
  /** Every deck ran and found nothing. */
  clean: boolean;
  /** Where the record was written (null when stale, or nothing ran). */
  recorded: string | null;
}

export { macroSignoffChecks };

export async function signoffMacro(projectDir: string, cell: string, pdk: LoadedPdk, opts: { checks?: string[]; timeoutMs?: number; cache?: boolean } = {}): Promise<MacroSignoffResult> {
  const m = macroSignoffInput(projectDir, cell, pdk);
  const checks = macroSignoffChecks(pdk, opts.checks);
  const lvs = macroLvsChecks(pdk);
  const jobs = checks.map((check) => buildSignoffJob(check, { ...m.input, ...(lvs.has(check) ? { schematicNetlist: m.schematicNetlist } : {}) }));
  const runs = jobs.length ? await runSignoffJobs(jobs, { techDir: techDir(pdk), timeoutMs: opts.timeoutMs ?? 3_600_000, ...(opts.cache === false ? { cache: false } : {}) }) : [];
  const reports = jobs.map((job, i) => readSignoffRun(job, runs[i]));
  const clean = reports.length > 0 && reports.every((r) => r.status === "ran" && r.clean);
  const record = m.stale ? null : macroSignoffRecordOf(m.manifest.contentHash, pdk.id, reports);
  const recorded = record ? writeMacroSignoff(projectDir, cell, record) : null;
  return { cell, stale: m.stale, reports, clean, recorded };
}

// Signing off a saved hardened macro on its own, pure: the sign-off input from the macro's own
// bytes (its GDS exactly as saved, LVS against the package's standard-cell netlist and the macro's
// powered CDL), the checks it is signed off with, and the record kept beside it
// (`macros/<cell>/signoff.json`, valid while the macro keeps its content hash). The CLI and MCP
// read the files with Node (`macroSignoffInput` in core/digital-macro-node.ts, tools/macro-signoff.ts);
// the app reads them through its backend and runs each deck as a job.

import type { MacroSignoffRecord } from "./digital-macro.ts";
import { readGds } from "./gds.ts";
import type { LayoutCell } from "./layout-types.ts";
import type { Pdk } from "./pdk.ts";
import { signoffChecks, type SignoffCheck, type SignoffReport } from "./signoff-checks.ts";
import type { SignoffInput } from "./signoff-job.ts";

/** The checks a macro is signed off with: `want`, or by default the package's DRC and LVS decks. Throws, saying what to do, on a check the package lacks. */
export function macroSignoffChecks(pdk: Pdk, want?: string[]): SignoffCheck[] {
  const all = signoffChecks(pdk);
  if (!all.length) throw new Error(`The ${pdk.manifest.name} package declares no sign-off decks (layout.signoff in its pdk.json), so a macro cannot be signed off on it here.`);
  if (want?.length) {
    const bad = want.filter((w) => !all.some((c) => c.check === w));
    if (bad.length) throw new Error(`The ${pdk.manifest.name} package has no ${bad.map((b) => `"${b}"`).join(", ")} check. Its sign-off checks: ${all.map((c) => c.check).join(", ") || "none"}.`);
    return want as SignoffCheck[];
  }
  return all.filter((c) => c.kind === "drc" || c.kind === "lvs").map((c) => c.check);
}

/** The package's LVS checks, which take the macro's schematic netlist. */
export const macroLvsChecks = (pdk: Pdk): Set<string> => new Set(signoffChecks(pdk).filter((c) => c.kind === "lvs").map((c) => c.check));

/**
 * The sign-off input of a macro from its saved files: `gds` checked exactly as it is, its standard
 * cells kept whole for LVS (those the package lists in `flatLvsCells` compared flat), and the
 * schematic netlist LVS compares against (the package's standard-cell netlist, then the macro's
 * CDL). Throws, saying what to do, when the GDS has no structure of the macro's name or the
 * standard-cell netlist is missing.
 */
export function macroSignoffJobInput(pdk: Pdk, cellName: string, gds: Uint8Array, macroCdl: string, stdCellCdl: Uint8Array | string | null): { input: SignoffInput; schematicNetlist: string } {
  const lib = readGds(gds);
  const placed = new Set(lib.cells.flatMap((c) => (c.refs ?? []).map((r) => r.cell)));
  if (!lib.cells.some((c) => c.name === cellName)) throw new Error(`${cellName}.gds has no structure ${cellName} (it has ${lib.cells.filter((c) => !placed.has(c.name)).map((c) => c.name).join(", ")}). Harden or import it again.`);
  const cfg = pdk.layout?.stdCells;
  if (stdCellCdl == null) throw new Error(`The ${pdk.manifest.name} standard-cell netlist is not installed. Reinstall the PDK.`);
  const libText = typeof stdCellCdl === "string" ? stdCellCdl : new TextDecoder().decode(stdCellCdl);
  const flatNames = new Set(cfg?.flatLvsCells ?? []);
  const children = lib.cells.map((c) => c.name).filter((n) => n !== cellName && placed.has(n));
  const layout = { name: cellName, shapes: [], devices: [], pins: [], ports: [] } as unknown as LayoutCell;
  const flat = children.filter((n) => flatNames.has(n));
  return {
    input: { pdk, layout, gds: { bytes: gds, kept: children.filter((n) => !flatNames.has(n)), ...(flat.length ? { flat } : {}) } },
    schematicNetlist: `${libText}\n${macroCdl}`,
  };
}

/** The record of a sign-off run of the macro with `contentHash`: the decks that ran, with their results; null when none ran. */
export function macroSignoffRecordOf(contentHash: string, pdkId: string, reports: Pick<SignoffReport, "check" | "title" | "status" | "clean" | "findings" | "summary">[], at = new Date().toISOString()): MacroSignoffRecord | null {
  const ran = reports.filter((r) => r.status === "ran");
  if (!ran.length) return null;
  return { contentHash, pdk: pdkId, at, checks: ran.map((r) => ({ check: r.check, title: r.title, status: r.status, clean: r.clean, findings: r.findings.length, summary: r.summary })) };
}

/** A new record over an old one: the old record's checks this run did not repeat are kept while it is of the same files. */
export function mergeMacroSignoff(old: MacroSignoffRecord | null | undefined, record: MacroSignoffRecord): MacroSignoffRecord {
  const kept = old && old.contentHash === record.contentHash ? old.checks.filter((c) => !record.checks.some((r) => r.check === c.check)) : [];
  return { ...record, checks: [...kept, ...record.checks] };
}

/** Why a value read from signoff.json is not a sign-off record, or null when it is one. */
export function macroSignoffRecordProblem(raw: unknown): string | null {
  const r = raw as Partial<MacroSignoffRecord> | null;
  if (!r || typeof r !== "object" || Array.isArray(r)) return "Bad sign-off record.";
  if (typeof r.contentHash !== "string" || !r.contentHash) return "Bad sign-off record: no contentHash.";
  if (typeof r.pdk !== "string" || typeof r.at !== "string") return "Bad sign-off record: no pdk or date.";
  if (!Array.isArray(r.checks) || r.checks.some((c) => !c || typeof c.check !== "string" || typeof c.status !== "string" || typeof c.clean !== "boolean")) return "Bad sign-off record: no checks.";
  return null;
}

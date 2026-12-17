// Foundry PCells in the app (core/pcell.ts): the generator runs in the window and cannot start
// Python, so before it generates, the cells a schematic's PCell devices need are asked of the
// backend (`Backend.pcells`: the dev backend runs core/pcell-node.ts; the desktop app does not run
// them yet) and handed to the generator; one that cannot be drawn is noted, so the generator draws
// the device itself and says why. Export and sign-off fetch a layout's cells the same way.
// The backend is passed in, so this is testable without one.

import { notePcellFailure, pcellFailureOf, pcellFilesOf, pcellRecordOf, pcellRecordProblems, pcellRequestsOf, providePcell, type PcellRecord } from "../../../core/pcell.ts";
import { foundryGdsBytes } from "../../../core/foundry-cells.ts";
import type { Pdk } from "../../../core/pdk.ts";
import type { Circuit } from "../../../core/netlist.ts";
import type { LayoutCell } from "../../../core/layout-types.ts";
import { base64Bytes } from "./macros.ts";

export interface PcellsAnswer {
  cells: { record: PcellRecord; gdsBase64: string }[];
  failed: { file: string; error: string; missingRuntime?: boolean }[];
  notes: string[];
}
export type PcellsFetch = (o: { dir?: string | null; requests?: { device: string; params: Record<string, number> }[]; files?: string[] }) => Promise<PcellsAnswer>;

/** What to do when the backend cannot draw PCells at all (the message it rejected with). */
export function pcellBackendFix(message: string): string {
  return /does not run foundry PCells/.test(message)
    ? "Generate it with the CLI or the MCP server, which keep the cell in the project's pcells/ folder."
    : "Check that the backend is running, then generate again.";
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Hands the answer's cells to the generator and the exporter, each checked against its record; returns the files taken. */
async function take(pdk: Pdk, ans: PcellsAnswer): Promise<Set<string>> {
  const got = new Set<string>();
  for (const c of Array.isArray(ans?.cells) ? ans.cells : []) {
    if (!c || typeof c.gdsBase64 !== "string") continue;
    const bytes = base64Bytes(c.gdsBase64);
    if (pcellRecordProblems(c.record, await sha256Hex(bytes)).length || c.record.pdk.id !== pdk.id) continue;
    providePcell(pdk.id, c.record, bytes);
    got.add(c.record.file);
  }
  return got;
}

/** Whether `circuit` names PCell cells this window holds neither drawn nor noted as failed. */
export function pcellsToFetch(pdk: Pdk, circuit: Pick<Circuit, "instances" | "subcircuits">): boolean {
  return pcellRequestsOf(pdk, circuit).some((r) => !pcellRecordOf(pdk.id, r.request.file) && !pcellFailureOf(pdk.id, r.request.file));
}

/**
 * Asks the backend for the cells `circuit`'s PCell devices need that this window does not hold yet.
 * Never rejects: a cell it cannot get is noted for the generator (which then draws the device itself,
 * saying why). Returns the backend's notes on the project's pcells/ folder.
 */
export async function preparePcells(pdk: Pdk, circuit: Pick<Circuit, "instances" | "subcircuits">, fetch: PcellsFetch, dir?: string | null): Promise<string[]> {
  const need = pcellRequestsOf(pdk, circuit).filter((r) => !pcellRecordOf(pdk.id, r.request.file) && !pcellFailureOf(pdk.id, r.request.file));
  if (!need.length) return [];
  let ans: PcellsAnswer;
  try {
    ans = await fetch({ dir: dir ?? null, requests: need.map((r) => ({ device: r.device, params: r.params })) });
  } catch (e) {
    const error = String((e as Error)?.message ?? e);
    for (const r of need) notePcellFailure(pdk.id, r.request.file, { error, fix: pcellBackendFix(error) });
    return [];
  }
  const got = await take(pdk, ans);
  const failed = new Map((Array.isArray(ans?.failed) ? ans.failed : []).map((f) => [f.file, f]));
  for (const r of need) {
    if (got.has(r.request.file)) continue;
    const f = failed.get(r.request.file);
    notePcellFailure(pdk.id, r.request.file, f ? { error: f.error, ...(f.missingRuntime ? { missingRuntime: true } : {}) } : { error: "the backend sent no cell for it" });
  }
  return Array.isArray(ans?.notes) ? ans.notes : [];
}

/**
 * Fetches the GDS of every PCell cell `layout` places that this window lacks (the project's
 * pcells/, else this computer's cache), for export and the decks. Throws, saying what to do, when
 * one cannot be had.
 */
export async function loadLayoutPcells(pdk: Pdk, layout: LayoutCell, fetch: PcellsFetch, dir?: string | null): Promise<void> {
  const files = pcellFilesOf(layout).filter((f) => !foundryGdsBytes(pdk.id, f));
  if (!files.length) return;
  let ans: PcellsAnswer;
  try {
    ans = await fetch({ dir: dir ?? null, files });
  } catch (e) {
    const error = String((e as Error)?.message ?? e);
    throw new Error(`${files[0]} is not loaded: ${error}. ${pcellBackendFix(error)}`);
  }
  const got = await take(pdk, ans);
  const lost = files.filter((f) => !got.has(f));
  if (lost.length) throw new Error(`${lost[0]} is missing from the project's pcells/ folder. Generate the layout again to draw it.`);
}

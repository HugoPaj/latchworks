// The layouts and the project: resetting the store, the layouts saved in the project's cells
// (with supply pins added to old ones), the foundry cells a layout places, and the open cell's
// layout and undo state. Import from model/layout-store.ts, never from this file.

import { addSupplyPins, type LayoutCell, supplyNets } from "../../../../core/layout.ts";
import { placedMacroFileProblem, placedMacroPrechecks, placedMacros, type PlacedMacroLocal } from "../../../../core/layout-macro.ts";
import type { MacroPrecheck } from "../../../../core/digital-macro.ts";
import { macroSignoffChecks } from "../../../../core/macro-signoff.ts";
import type { Pdk } from "../../../../core/pdk.ts";
import { base64Bytes } from "../macros.ts";
import { loadLayoutPcells } from "../pcells.ts";
import { PCELL_DIR, pcellFilesOf } from "../../../../core/pcell.ts";
import { backend } from "../../bridge.ts";
import { foundryFileMismatch, missingFoundryFiles, pinnedTechFileSha256, provideFoundryGds } from "../../../../core/foundry-cells.ts";
import { derived, pdkOf, useApp } from "../../store.ts";
import { layoutCircuit } from "../../../../core/model/circuit.ts";
import { wrapsCore } from "../../../../core/layout-core.ts";
import type { Cell, Project } from "../../../../core/model/types.ts";
import { type LayoutState, get, initialLayoutState, set } from "./state.ts";
import { resetWorkerState } from "./worker-sync.ts";

/** Clears all layout, DRC, LVS, PEX, signoff, and selection state when closing or switching projects. */
export function resetLayoutStore() {
  resetWorkerState();
  set(initialLayoutState());
}

const upgraded = new WeakMap<LayoutCell, LayoutCell>();

/**
 * A saved layout as the workspace shows it: one from before layouts carried supply pins gets
 * pins on the supply and ground rails its devices use (`addSupplyPins`: nothing is redrawn, so
 * hand edits stay). The project takes the pins with the cell's next layout edit.
 */
export function withSupplyPins(project: Project, cell: Cell, layout: LayoutCell): LayoutCell {
  // A chip, a harness or an RF probe frame is drawn around its core, whose own pins are what the decks see.
  if (wrapsCore(layout)) return layout;
  const hit = upgraded.get(layout);
  if (hit) return hit;
  const pdk = pdkOf(project);
  if (!pdk || pdk.id !== layout.pdk) return layout;
  let out = layout;
  try {
    out = addSupplyPins(layout, supplyNets(layoutCircuit(cell, { pdk, project }).circuit)).layout;
  } catch {
    // A schematic that does not netlist yet: show the layout as saved.
  }
  upgraded.set(layout, out);
  return out;
}

/** Resets layout state and hydrates per-cell layouts saved inside `project`. */
export function hydrateLayouts(project: Project) {
  resetLayoutStore();
  const layouts: Record<string, LayoutCell> = {};
  for (const c of project.cells) {
    if (c.layout) layouts[c.id] = withSupplyPins(project, c, c.layout);
  }
  if (Object.keys(layouts).length) set({ layouts });
}

/** Updates `useLayout.layouts` from `project` after external reload, shared adoption, or crash recovery. */
export function syncLayoutsFromProject(project: Project) {
  const cur = get().layouts;
  let changed = false;
  const next: Record<string, LayoutCell> = {};
  for (const c of project.cells) {
    if (c.layout) {
      next[c.id] = withSupplyPins(project, c, c.layout);
      if (cur[c.id] !== next[c.id]) changed = true;
    }
  }
  if (!changed && Object.keys(cur).length === Object.keys(next).length) return;
  set({ layouts: next });
}

/**
 * Fetches the foundry GDS files (bipolars, pads) a layout places from the installed PDK, so
 * export, sign-off and tapeout can write the foundry's own structures; and, when it places
 * hardened macros, each one's GDS and CDL from the project's `macros/<cell>/` (`loadPlacedMacros`)
 * with the package's standard-cell netlist the decks compare their cells against.
 */
export async function loadFoundryCells(layout: LayoutCell, pdkId = layout.pdk, extra: string[] = []): Promise<void> {
  const pdk = derived()?.env.pdk;
  if (placedMacros(layout).length) {
    await loadPlacedMacros(layout, pdkId);
    const cdl = pdk?.id === pdkId ? pdk.layout?.stdCells?.cdl : undefined;
    if (cdl) extra = [...extra, cdl];
  }
  // The cells foundry PCells drew for it, from the project's pcells/ (or this computer's cache).
  if (pdk?.id === pdkId && pcellFilesOf(layout).length) {
    const api = await backend();
    await loadLayoutPcells(pdk, layout, (o) => api.pcells(pdkId, o), useApp.getState().dir);
  }
  const missing = missingFoundryFiles(pdkId, layout, extra).filter((f) => !f.startsWith(`${PCELL_DIR}/`));
  if (!missing.length) return;
  const api = await backend();
  for (const f of missing) {
    const bytes = await api.readPdkCellFile(pdkId, f);
    // The backend unpacks a compressed copy; check what arrived against the package's pin.
    const want = pdk?.id === pdkId ? pinnedTechFileSha256(pdk, f) : null;
    if (want) {
      const got = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)), (x) => x.toString(16).padStart(2, "0")).join("");
      if (got !== want) throw new Error(foundryFileMismatch(pdkId, f, want, got));
    }
    provideFoundryGds(pdkId, f, bytes);
  }
}

/**
 * Reads each hardened macro the layout places from the project folder's `macros/<cell>/` (its GDS
 * and powered CDL) and hands them to export and the decks, as the CLI's `provideMacroFiles` does.
 * Always read again, since a macro may have been hardened again since. Throws, saying what to do,
 * when the project is not in a folder, a macro is missing, its files fail their hash, or they are
 * of other files than the placement was made from (`placedMacroFileProblem`).
 */
export async function loadPlacedMacros(layout: LayoutCell, pdkId = layout.pdk): Promise<string[]> {
  const placed = placedMacros(layout);
  if (!placed.length) return [];
  const dir = useApp.getState().dir;
  if (!dir) throw new Error(`Save the project to a folder first: ${placed[0].cell}'s files live in macros/.`);
  const api = await backend();
  const local = new Map((await api.listMacros(dir)).map((m) => [m.cellName, m]));
  const out: string[] = [];
  for (const f of placed) {
    const info = local.get(f.cell);
    const problem = placedMacroFileProblem(f, info?.localContentHash ? { contentHash: info.localContentHash, hashOk: info.hashOk } : null);
    if (problem) throw new Error(problem);
    const views = await api.readMacro(dir, f.cell, { includeGds: true });
    if (!views?.gdsBase64 || views.views.cdl == null) throw new Error(`macros/${f.cell}/ has no GDS or CDL. Harden or import it again.`);
    provideFoundryGds(pdkId, f.file, base64Bytes(views.gdsBase64));
    provideFoundryGds(pdkId, f.macro!.cdl, new TextEncoder().encode(views.views.cdl));
    out.push(f.cell);
  }
  return out;
}

/**
 * The tapeout precheck's checks of the hardened macros a layout places (`placedMacroPrechecks`),
 * from the project folder's copies: each one's files, its hash against the placement, its own
 * sign-off record (`signoff.json`) on the package's DRC and LVS decks, and its ground. Empty when
 * the layout places none; without a folder every macro is reported missing.
 */
export async function placedMacroPrechecksOf(layout: LayoutCell, pdk: Pdk, parentGround?: string): Promise<MacroPrecheck[]> {
  const placed = placedMacros(layout);
  if (!placed.length) return [];
  const dir = useApp.getState().dir;
  const list = dir ? await (await backend()).listMacros(dir) : [];
  const local: Record<string, PlacedMacroLocal | null> = {};
  for (const f of placed) {
    const m = list.find((x) => x.cellName === f.cell);
    local[f.cell] = m?.manifest && m.localContentHash ? { contentHash: m.localContentHash, hashOk: m.hashOk, signoff: m.signoff ?? null, ...(m.manifest.isolatedGround ? { isolatedGround: m.manifest.isolatedGround } : {}) } : null;
  }
  let decks: string[] = [];
  try {
    decks = macroSignoffChecks(pdk);
  } catch {
    decks = [];
  }
  return placedMacroPrechecks(layout, local, { decks, ...(parentGround ? { parentGround } : {}) });
}

/** The layout of the cell open in the schematic editor. */
export function currentLayout(s: LayoutState = get()): LayoutCell | null {
  const id = useApp.getState().cellId;
  return s.layouts[id] ?? null;
}

export function canUndo(s: LayoutState = get()): boolean {
  const id = useApp.getState().cellId;
  return (s.past[id]?.length ?? 0) > 0;
}

export function canRedo(s: LayoutState = get()): boolean {
  const id = useApp.getState().cellId;
  return (s.future[id]?.length ?? 0) > 0;
}

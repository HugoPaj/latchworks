// The layouts and the project: resetting the store, the layouts saved in the project's cells
// (with supply pins added to old ones), the foundry cells a layout places, and the open cell's
// layout and undo state. Import from model/layout-store.ts, never from this file.

import { addSupplyPins, type LayoutCell, supplyNets } from "../../../../core/layout.ts";
import { backend } from "../../bridge.ts";
import { foundryFileMismatch, missingFoundryFiles, pinnedTechFileSha256, provideFoundryGds } from "../../../../core/foundry-cells.ts";
import { derived, pdkOf, useApp } from "../../store.ts";
import { toCircuit } from "../../../../core/model/circuit.ts";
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
  // A chip or a harness is drawn around its core, whose own pins are what the decks see.
  if (layout.chip || layout.harness) return layout;
  const hit = upgraded.get(layout);
  if (hit) return hit;
  const pdk = pdkOf(project);
  if (!pdk || pdk.id !== layout.pdk) return layout;
  let out = layout;
  try {
    out = addSupplyPins(layout, supplyNets(toCircuit(cell, { pdk, project }).circuit)).layout;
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
 * export, sign-off and tapeout can write the foundry's own structures.
 */
export async function loadFoundryCells(layout: LayoutCell, pdkId = layout.pdk, extra: string[] = []): Promise<void> {
  const missing = missingFoundryFiles(pdkId, layout, extra);
  if (!missing.length) return;
  const api = await backend();
  const pdk = derived()?.env.pdk;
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

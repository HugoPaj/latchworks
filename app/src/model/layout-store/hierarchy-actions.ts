// Hierarchy actions: selecting, placing and moving placed sub-cells, descending into one and
// returning up, and bringing placed cells up to date.
// Composed into `layoutActions` in model/layout-store.ts; import them from there, never from this file.

import { placementBeside, moveRef as moveRefCore, placeMacro as placeMacroCore, placeSubcell, type MacroPlacement } from "../../../../core/layout-hierarchy.ts";
import type { Circuit } from "../../../../core/netlist.ts";
import { layoutCircuit } from "../../../../core/model/circuit.ts";
import { projectMacroLayouts } from "../macros.ts";
import { foundryCellView } from "../../../../core/gds-import.ts";
import { actions, currentCell, derived, useApp } from "../../store.ts";
import { get, set } from "./state.ts";
import { currentLayout, loadFoundryCells } from "./project-sync.ts";
import { applyEdit, fail, generateFor, placedCellId, putLayout, selectedRefIds, withPlacedUpdated } from "./helpers.ts";
import { layoutActions } from "../layout-store.ts";

export const hierarchyActions = {
  // ---------- hierarchy ----------

  /** Selects a placed sub-cell (null clears it); `add` (Shift+click) adds it to the selection, or takes it out. */
  selectRef(id: string | null, add = false) {
    if (id && add) {
      const now = selectedRefIds();
      const refs = now.includes(id) ? now.filter((x) => x !== id) : [...now, id];
      const selected = get().selected;
      set({ selectedRef: refs.includes(id) ? id : refs[refs.length - 1] ?? null, selectedRefs: refs, refsWith: selected });
      return;
    }
    const selected: string[] = id ? [] : get().selected;
    set({ selectedRef: id, selectedRefs: id ? [id] : [], refsWith: selected, ...(id ? { selected, selectedInstance: null } : {}) });
  },

  setPlaceOpen(open: boolean) {
    if (open && !currentLayout()) {
      actions.toast("Generate or draw this cell's layout first (Layout, Generate), then place other cells in it.");
      return;
    }
    set({ placeOpen: open });
  },

  /**
   * Places another cell's layout in this one, to the right of what is there (its own layout
   * when it has one here, else one generated from its schematic). Its pins join the nets of
   * the same name: draw the wires to them, and LVS checks it.
   */
  placeCell(cellId: string) {
    const app = useApp.getState();
    const child = app.project?.cells.find((c) => c.id === cellId);
    if (!child) return;
    if (cellId === app.cellId) {
      actions.toast("A cell cannot be placed inside itself. Pick another cell.");
      return;
    }
    let def = get().layouts[cellId];
    try {
      if (!def) {
        def = generateFor(child);
        set({ layouts: { ...get().layouts, [cellId]: def } });
        actions.setCellLayout(cellId, def);
      }
    } catch (e) {
      fail(new Error(`${child.name} has no layout yet and none could be generated: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    let placed = "";
    const ok = applyEdit((l) => {
      // A cell placed here already: another copy of the same version (Update placed cells brings in a newer one).
      const same = (l.refs ?? []).find((r) => placedCellId(currentCell(), r) === cellId);
      const use = same && l.library?.[same.cell] ? l.library[same.cell] : def!;
      const r = placeSubcell(l, use, placementBeside(l, use, 10 * l.lambda), { source: cellId });
      placed = r.id;
      return r.layout;
    });
    if (ok) {
      set({ selectedRef: placed, selected: [], selectedInstance: null, placeOpen: false, zoomRequest: { n: get().zoomRequest.n + 1 } });
      actions.toast(`Placed ${child.name} as ${placed}. Its pins join the nets of the same name: route to them, then run LVS.`);
    }
  },

  /**
   * Places one of the project's hardened macros (its outline, keep-out and pins from the project's
   * record) beside what is there, as one undo step, with a stub or strap from each pin to an access
   * point outside its keep-out (`placeMacro`). Its pins take the nets of the schematic's block of it.
   */
  placeMacro(cellName: string) {
    const d = derived();
    const cell = currentCell();
    if (!d || !cell) return;
    const macro = projectMacroLayouts(useApp.getState().project, d.env.pdk).cells[cellName];
    if (!macro) {
      actions.toast(`${cellName} is not a macro of this project. Harden or import it first.`);
      return;
    }
    let circuit: Circuit | null = null;
    try {
      circuit = layoutCircuit(cell, d.env).circuit;
    } catch {
      // A schematic that does not netlist yet: the pins keep their own names.
    }
    let placed: MacroPlacement | null = null;
    const ok = applyEdit((l) => {
      placed = placeMacroCore(l, macro, null, circuit);
      return placed.layout;
    });
    const r = placed as MacroPlacement | null;
    if (ok && r) {
      set({ selectedRef: r.id, selected: [], selectedInstance: null, placeOpen: false, zoomRequest: { n: get().zoomRequest.n + 1 } });
      actions.toast(`Placed ${cellName} as ${r.id}. Route its ${r.access.length} pin${r.access.length === 1 ? "" : "s"}, then run DRC and LVS.`);
    }
  },

  /** Moves a placed sub-cell by (dx, dy) nm on the grid. */
  moveRef(id: string, dx: number, dy: number) {
    if (applyEdit((l) => moveRefCore(l, id, dx, dy), { select: "keep" })) set({ selectedRef: id });
  },

  /** Opens the selected placed sub-cell's own layout for editing; Return brings the edits back. */
  descend() {
    const layout = currentLayout();
    const id = get().selectedRef;
    const ref = id ? layout?.refs?.find((r) => r.id === id) : undefined;
    if (!layout || !ref) {
      actions.toast("Select a placed cell first (click its outline), then descend into it.");
      return;
    }
    const def = layout.library?.[ref.cell];
    if (def?.foundry) {
      const pdk = derived()?.env.pdk;
      if (!pdk) return;
      const f = def.foundry;
      // The foundry drew it: open its real geometry to look at, not to edit.
      void loadFoundryCells(layout, pdk.id)
        .then(() => {
          set({ foundryPeek: { ref: ref.id, cell: f.structure, label: f.label ?? f.structure, layout: foundryCellView(pdk, f) }, zoomRequest: { n: get().zoomRequest.n + 1 } });
          actions.toast(`${f.label ?? f.structure} is a fixed foundry cell: shown read-only. Move, turn or mirror ${ref.id} in the cell above; Return (Shift+X) goes back.`);
        })
        .catch(fail);
      return;
    }
    const target = placedCellId(currentCell(), ref);
    if (!target || !def || !useApp.getState().project?.cells.some((c) => c.id === target)) {
      actions.toast(`${ref.id} was not placed from a cell of this project, so there is no cell to open. Its layout can still be moved, turned and checked here.`);
      return;
    }
    // Edit the copy that is placed here; a layout of the cell made on its own is kept in its undo history.
    const own = get().layouts[target];
    if (!own || own.name !== def.name) putLayout(def, true, target);
    actions.descendBlock(target, ref.id);
    set({ selected: [], selectedInstance: null, selectedRef: null, lvs: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Goes back up to the cell this one was descended from, putting this cell's edited layout into every placement of it there. */
  returnUp() {
    if (get().foundryPeek) {
      set({ selectedRef: get().foundryPeek!.ref, foundryPeek: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
      return;
    }
    const app = useApp.getState();
    const frame = app.hierarchyStack[app.hierarchyStack.length - 1];
    if (!frame) {
      actions.toast("This is the top cell: there is nothing to return to. Descend into a placed cell first (select it, then X).");
      return;
    }
    const child = get().layouts[app.cellId];
    const parent = get().layouts[frame.cellId];
    const parentCell = app.project?.cells.find((c) => c.id === frame.cellId);
    try {
      if (parent && child) {
        const next = withPlacedUpdated(parent, parentCell, app.cellId, child);
        if (next !== parent) putLayout(next, true, frame.cellId);
      }
    } catch (e) {
      fail(e);
      return;
    }
    actions.ascendHierarchy();
    set({ selected: [], selectedInstance: null, selectedRef: frame.instanceName, lvs: null, zoomRequest: { n: get().zoomRequest.n + 1 } });
    if (get().liveDrc) layoutActions.runDrcNow();
  },

  /** Puts the current layout of every placed cell (as edited on its own) into this layout. */
  updatePlaced() {
    const layout = currentLayout();
    if (!layout?.refs?.length) {
      actions.toast("This layout places no other cells. Place one first (Layout, Place cell).");
      return;
    }
    const cell = currentCell();
    let changed = 0;
    applyEdit((l) => {
      let next = l;
      for (const id of new Set(l.refs!.map((r) => placedCellId(cell, r)).filter((x): x is string => !!x))) {
        const own = get().layouts[id];
        if (!own) continue;
        const after = withPlacedUpdated(next, cell, id, own);
        if (after !== next) changed++;
        next = after;
      }
      return next;
    }, { select: "keep" });
    actions.toast(changed ? `Updated ${changed} placed cell${changed > 1 ? "s" : ""}. Run LVS to check the connections.` : "Every placed cell already shows its current layout.");
  },
};

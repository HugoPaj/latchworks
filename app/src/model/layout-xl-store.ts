// Layout XL actions of the layout workspace: updating the layout from the schematic in place
// (ECO), the inspector (shape, device and placed-cell properties, per-instance PCell
// overrides), layout constraints (matched groups, symmetry, nets) kept on the cell, and
// abutting two transistors. Every layout change is one undo step through `applyEdit`; the
// pure logic is in core/layout-eco.ts, core/layout-constraints.ts and core/layout-edit.ts.

import { create } from "zustand";
import {
  abutInstances,
  checkLayoutConstraints,
  diffLayoutAgainstSource,
  regenerateDevice,
  removeConstraint as removeConstraintCore,
  setDeviceOverride as setDeviceOverrideCore,
  updateLayoutFromSource,
  upsertConstraint as upsertConstraintCore,
  validateConstraints,
  type ConstraintFinding,
  type DeviceConstraint,
  type EcoDiff,
  type EcoSummary,
  type LayoutCell,
  type LayoutConstraint,
} from "../../../core/layout.ts";
import { editShapeProps, type ShapeProps } from "../../../core/layout-edit.ts";
import { layoutCoreOrSelf, wrapsCore } from "../../../core/layout-core.ts";
import { layoutCircuit } from "../../../core/model/circuit.ts";
import type { Cell } from "../../../core/model/types.ts";
import { actions, currentCell, derived, useApp } from "../store.ts";
import { applyEdit, currentLayout, fail, fetchPcellsFor, generateOptionsFor, layoutActions, placedCellId, useLayout } from "./layout-store.ts";

interface LayoutXlState {
  /** The inspector panel is shown (Q). */
  inspectorOpen: boolean;
  /** The last update from the schematic, for the inspector's report. */
  lastEco: EcoSummary | null;
}

const isInspectOpen = (s: { drawer: string; drawerOpen: boolean }) => s.drawerOpen && s.drawer === "inspect";

export const useLayoutXl = create<LayoutXlState>(() => ({
  inspectorOpen: isInspectOpen(useLayout.getState()),
  lastEco: null,
}));

useLayout.subscribe((s) => {
  const open = isInspectOpen(s);
  if (useLayoutXl.getState().inspectorOpen !== open) useLayoutXl.setState({ inspectorOpen: open });
});

export type DeviceOverride = Partial<Omit<DeviceConstraint, "id" | "kind" | "device">>;

// The diff is cached on the layout and the cell (both are replaced, never changed, on an edit).
let diffCache: { layout: LayoutCell; cell: Cell; diff: EcoDiff | null } | null = null;

/** What differs between the open cell's schematic and its layout, or null when it cannot tell (no layout, a schematic that does not netlist). */
export function sourceDiff(layout: LayoutCell | null = currentLayout(), cell: Cell | null | undefined = currentCell(useApp.getState())): EcoDiff | null {
  if (!layout || !cell || wrapsCore(layout)) return null;
  if (diffCache && diffCache.layout === layout && diffCache.cell === cell) return diffCache.diff;
  let diff: EcoDiff | null = null;
  try {
    const d = derived();
    if (d && d.cell.id === cell.id) diff = diffLayoutAgainstSource(layoutCircuit(cell, d.env).circuit, layout, { pdk: d.env.pdk });
  } catch {
    diff = null;
  }
  diffCache = { layout, cell, diff };
  return diff;
}

/** The open cell's constraints checked against its layout, and against its schematic. */
export function constraintFindings(layout: LayoutCell | null = currentLayout(), cell: Cell | null | undefined = currentCell(useApp.getState())): ConstraintFinding[] {
  const list = cell?.layoutConstraints;
  if (!list?.length || !cell) return [];
  const out: ConstraintFinding[] = [];
  try {
    const d = derived();
    if (d && d.cell.id === cell.id) out.push(...validateConstraints(list, layoutCircuit(cell, d.env).circuit));
  } catch {
    // A schematic that does not netlist: the layout check still runs.
  }
  if (layout) out.push(...checkLayoutConstraints(layoutCoreOrSelf(layout), list));
  return out;
}

function eco(): { circuit: ReturnType<typeof layoutCircuit>["circuit"]; cell: Cell; pdk: NonNullable<ReturnType<typeof derived>>["env"]["pdk"] } {
  const d = derived();
  if (!d) throw new Error("Open a schematic first.");
  return { circuit: layoutCircuit(d.cell, d.env).circuit, cell: d.cell, pdk: d.env.pdk };
}

/** Placed blocks remember the project cell they came from (for descending into them). */
const withSources = (layout: LayoutCell, cell: Cell): LayoutCell =>
  layout.refs ? { ...layout, refs: layout.refs.map((r) => { if (r.source || r.device) return r; const src = placedCellId(cell, r); return src ? { ...r, source: src } : r; }) } : layout;

function ecoReport(s: EcoSummary): string {
  const parts = [
    s.added.length && `added ${s.added.join(", ")}`,
    s.removed.length && `removed ${s.removed.join(", ")}`,
    s.regenerated.length && `redrew ${s.regenerated.join(", ")} in place`,
    s.relocated.length && `moved ${s.relocated.join(", ")} beside the layout (no room where they were)`,
    s.rewired.length && `rewired ${s.rewired.join(", ")}`,
    s.kept.length && `kept ${s.kept.join(", ")} (no longer in the schematic)`,
  ].filter(Boolean);
  const tail = s.unrouted.length ? ` Route ${s.unrouted.join(", ")} by hand: the ratsnest shows the open connections.` : "";
  return `${parts.length ? `Updated from the schematic: ${parts.join("; ")}.` : "The layout already matches the schematic."}${tail}${s.notes.length ? ` ${s.notes.join(" ")}` : ""}`;
}

/** Sets the open cell's constraints (undoable with the schematic; saved in the cell's file). */
function putConstraints(next: LayoutConstraint[]) {
  actions.edit((c) => {
    if (JSON.stringify(c.layoutConstraints ?? []) === JSON.stringify(next)) return c;
    if (next.length) return { ...c, layoutConstraints: next };
    const { layoutConstraints: _drop, ...rest } = c;
    return rest;
  });
}

export const layoutXlActions = {
  toggleInspector(open?: boolean) {
    const { drawer, drawerOpen } = useLayout.getState();
    if (open === false) {
      if (drawerOpen && drawer === "inspect") useLayout.setState({ drawerOpen: false });
    } else if (open === true) {
      useLayout.setState({ drawer: "inspect", drawerOpen: true });
    } else {
      if (drawerOpen && drawer === "inspect") useLayout.setState({ drawerOpen: false });
      else useLayout.setState({ drawer: "inspect", drawerOpen: true });
    }
  },

  /**
   * Brings the layout up to date with the schematic in place (one undo step): new devices and
   * blocks placed beside it and routed, removed ones taken out, resized ones redrawn where they
   * stand, rewired ones joined to their new nets. Hand edits elsewhere stay.
   */
  updateFromSource(opts: { removeOrphans?: boolean } = {}, pcellsFetched = false): void | Promise<void> {
    try {
      const { circuit, cell, pdk } = eco();
      // The PCell cells a resized or added device needs, from the backend first, as Generate does.
      const fetching = pcellsFetched ? null : fetchPcellsFor(cell, currentLayout());
      // Only for the cell it was asked for: another opened meanwhile is left alone.
      if (fetching) return fetching.then(() => (derived()?.cell.id === cell.id ? layoutXlActions.updateFromSource(opts, true) : undefined));
      let summary: EcoSummary | null = null;
      const done = applyEdit((layout) => {
        const r = updateLayoutFromSource(circuit, layout, { pdk }, { ...generateOptionsFor(cell), ...opts });
        summary = r.summary;
        return withSources(r.layout, cell);
      }, { select: "keep" });
      if (summary) {
        useLayoutXl.setState({ lastEco: summary });
        actions.toast(ecoReport(summary));
      } else if (!done && currentLayout()) actions.toast("The layout already matches the schematic.");
    } catch (e) {
      fail(e);
    }
  },

  /** Sets a per-instance PCell override of `device` and redraws it where it stands (one undo step for the layout). */
  setDeviceOverride(device: string, patch: DeviceOverride) {
    try {
      const { circuit, cell, pdk } = eco();
      const list = setDeviceOverrideCore(cell.layoutConstraints, device, patch);
      putConstraints(list);
      const fresh = { ...cell, ...(list.length ? { layoutConstraints: list } : { layoutConstraints: undefined }) };
      let summary: EcoSummary | null = null;
      applyEdit((layout) => {
        const r = regenerateDevice(circuit, layout, { pdk }, device, { ...generateOptionsFor(fresh), layoutConstraints: list });
        summary = r.summary;
        return r.layout;
      }, { select: "keep" });
      if (summary) {
        const s = summary as EcoSummary;
        useLayoutXl.setState({ lastEco: s });
        if (s.relocated.length || s.unrouted.length || s.notes.length) actions.toast(ecoReport(s));
      }
      useLayout.setState({ selectedInstance: device });
    } catch (e) {
      fail(e);
    }
  },

  /** Adds or replaces a constraint; Regenerate or a redraw of its devices applies a matched group or symmetry. */
  upsertConstraint(c: LayoutConstraint) {
    const cell = currentCell(useApp.getState());
    if (!cell) return;
    putConstraints(upsertConstraintCore(cell.layoutConstraints, c));
  },

  removeConstraint(id: string) {
    const cell = currentCell(useApp.getState());
    if (!cell) return;
    putConstraints(removeConstraintCore(cell.layoutConstraints, id));
  },

  /** Redraws the devices of a constraint in place with it applied (a matched group becomes its modgen). */
  applyConstraint(id: string) {
    const cell = currentCell(useApp.getState());
    const c = cell?.layoutConstraints?.find((x) => x.id === id);
    if (!c) return;
    if (c.kind === "symmetry" || c.kind === "net") {
      actions.toast(c.kind === "symmetry" ? "Symmetry is a placement: Regenerate to mirror the pairs (Options, Floorplan: Automatic or Symmetric)." : "Net constraints are checked, not drawn: widen or shield the net's wires, and the check updates.");
      return;
    }
    const first = c.kind === "matched-group" ? c.devices[0] : c.device;
    try {
      const { circuit, cell: fresh, pdk } = eco();
      applyEdit((layout) => regenerateDevice(circuit, layout, { pdk }, first, generateOptionsFor(fresh)).layout, { select: "keep" });
    } catch (e) {
      fail(e);
    }
  },

  /** Sets a shape's edges (nm), layer or net from the inspector. */
  editShape(id: string, props: ShapeProps) {
    applyEdit((layout) => editShapeProps(layout, id, props), { select: "keep" });
  },

  /** Puts a placed sub-cell at (x, y) nm. */
  moveRefTo(id: string, x: number, y: number) {
    const ref = currentLayout()?.refs?.find((r) => r.id === id);
    if (ref && (x !== ref.x || y !== ref.y)) layoutActions.moveRef(id, x - ref.x, y - ref.y);
  },

  /** Moves transistor `b` against transistor `a` as close as the rules allow. */
  abut(a: string, b: string) {
    let gap = 0;
    if (applyEdit((layout) => { const r = abutInstances(layout, a, b); gap = r.gap; return r.layout; }, { select: "keep" }))
      actions.toast(`${b} abutted to ${a}: ${(gap / 1000).toFixed(3).replace(/\.?0+$/, "") || "0"} µm apart.`);
  },
};

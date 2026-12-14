// Layout intent from the schematic editor: the selection matched, made symmetric, a net's rule
// set, a constraint edited or removed. Each change is one undo step of the schematic
// (`actions.edit`), saved in the cell's file and carried in a live session like any cell field;
// the Layout Inspector reads the same `Cell.layoutConstraints`. Pure logic: schematic-constraints.ts.

import { removeConstraint, type LayoutConstraint, type MatchedGroupConstraint, type ModgenPattern } from "../../../core/layout-constraints.ts";
import { layoutCircuit } from "../../../core/model/circuit.ts";
import type { Circuit } from "../../../core/netlist.ts";
import { actions, derived, useApp } from "../store.ts";
import { panelActions } from "../ui/panels.ts";
import { dropDevices, editGroup, layoutIdsOf, matchSelection, setNetRule, symmetrizeSelection, withConstraints, type ConstraintBadge, type EditResult, type NetRulePatch } from "./schematic-constraints.ts";

function context() {
  const d = derived();
  if (!d) return null;
  let circuit: Circuit | undefined;
  try {
    circuit = layoutCircuit(d.cell, d.env).circuit;
  } catch {
    // A schematic that does not netlist yet: the edit is checked against the drawing alone.
  }
  return { ...d, circuit, list: d.cell.layoutConstraints };
}

/** Applies an edit's result as one undo step, or says why it was refused. */
function commit(r: EditResult, say = true): boolean {
  if ("error" in r) {
    actions.toast(r.error);
    return false;
  }
  actions.edit((c) => withConstraints(c, r.list));
  if (say && r.message) actions.toast(r.message);
  return true;
}

export const constraintActions = {
  /** Matches the selected devices as one group (one undo step), and shows it in Properties. */
  match(pattern?: ModgenPattern) {
    const ctx = context();
    if (!ctx) return;
    if (commit(matchSelection(ctx.list, ctx.cell, ctx.env, useApp.getState().selection.parts, pattern, ctx.circuit))) panelActions.showProps(true);
  },

  /** Makes the selected devices symmetric pairs about one axis (one undo step). */
  symmetric() {
    const ctx = context();
    if (!ctx) return;
    if (commit(symmetrizeSelection(ctx.list, ctx.cell, ctx.env, useApp.getState().selection.parts, ctx.circuit))) panelActions.showProps(true);
  },

  /** Opens the selected wire's net rule in Properties. */
  netRule() {
    const s = useApp.getState();
    if (!s.selection.wires.length) return actions.toast("Select a wire first. Its net's rule opens in Properties.");
    if (s.selection.wires.length > 1 || s.selection.parts.length) actions.select([], [s.selection.wires[0]]);
    panelActions.showProps(true);
  },

  /** Sets a net's width, shield or differential partner (one undo step). */
  setNetRule(net: string, patch: NetRulePatch) {
    const ctx = context();
    if (!ctx) return;
    commit(setNetRule(ctx.list, net, patch, ctx.circuit), false);
  },

  /** A matched group's pattern, dummies or guard ring (one undo step). */
  editGroup(id: string, patch: Partial<Pick<MatchedGroupConstraint, "pattern" | "dummies" | "guardRing">>) {
    const ctx = context();
    if (!ctx) return;
    commit(editGroup(ctx.list, ctx.cell, ctx.env, id, patch), false);
  },

  /** Removes a whole constraint (one undo step). */
  remove(id: string) {
    const ctx = context();
    if (!ctx) return;
    commit({ list: removeConstraint(ctx.list, id), id, message: "" });
  },

  /** Takes the selected parts out of their matched groups and symmetric pairs (one undo step). */
  clearSelection() {
    const ctx = context();
    if (!ctx) return;
    const ids = useApp.getState().selection.parts.flatMap((id) => {
      const p = ctx.cell.parts.find((x) => x.id === id);
      return p ? layoutIdsOf(p) : [];
    });
    commit({ list: dropDevices(ctx.list, ids), id: "", message: "" });
  },

  /** Takes these layout ids out of one constraint's group or pair (one undo step). */
  leave(id: string, devices: string[]) {
    const ctx = context();
    if (!ctx) return;
    const c = ctx.list?.find((x) => x.id === id);
    if (!c) return;
    const rest = dropDevices([c], devices);
    commit({ list: (ctx.list ?? []).flatMap((x): LayoutConstraint[] => (x.id === id ? rest : [x])), id, message: "" });
  },

  /** A badge was clicked: select its whole group, pair or net. */
  selectBadge(b: ConstraintBadge) {
    actions.select(b.parts, b.wires);
  },
};

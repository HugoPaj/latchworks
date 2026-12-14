// The Layout intent submenu of the schematic's right-click menu: match the selection (by
// pattern), make it symmetric, a net's rule, or remove what a part or net carries. Every item is
// one undo step (model/schematic-constraints-actions.ts).

import type { Net } from "../../../core/model/connectivity.ts";
import type { Part } from "../../../core/model/types.ts";
import { actions, derived, useApp } from "../store.ts";
import type { MenuItem } from "../ui/context-menu-logic.ts";
import { panelActions } from "../ui/panels.ts";
import { constraintActions } from "../model/schematic-constraints-actions.ts";
import { constraintNet, constraintsOfPart, groupOfSelection, matchProblem, netConstraintOf, pairOf, PATTERN_LABEL, patternsFor, selectionTargets } from "../model/schematic-constraints.ts";
import type { ModgenPattern } from "../../../core/layout-constraints.ts";

const ALL: ModgenPattern[] = ["common-centroid-1d", "common-centroid-2d", "interdigitated"];

/** For several selected parts: Match ▸ pattern, Symmetric, Clear. */
export function selectionIntentMenu(): MenuItem | null {
  const s = useApp.getState();
  const d = derived(s);
  if (!d) return null;
  const { targets, skipped } = selectionTargets(d.cell, d.env, s.selection.parts);
  if (!targets.length) return null;
  const why = matchProblem(targets, skipped);
  const ok = patternsFor(targets[0].kind);
  const current = groupOfSelection(d.cell.layoutConstraints, d.cell, d.env, s.selection.parts)?.pattern;
  const constrained = s.selection.parts.some((id) => {
    const p = d.cell.parts.find((x) => x.id === id);
    const c = p ? constraintsOfPart(d.cell.layoutConstraints, p) : null;
    return !!c && (c.groups.length > 0 || c.pairs.length > 0);
  });
  return {
    label: "Layout intent",
    id: "layout-intent",
    submenu: [
      {
        label: "Match",
        id: "intent-match",
        disabled: !!why,
        disabledReason: why ?? undefined,
        submenu: ALL.map((p) => ({
          label: PATTERN_LABEL[p],
          id: `intent-match-${p}`,
          checked: current === p,
          disabled: !ok.includes(p),
          disabledReason: "Drawn for transistors and MIM capacitors only",
          onClick: () => constraintActions.match(p),
        })),
      },
      { label: "Symmetric", id: "intent-symmetric", disabled: targets.length < 2 || skipped.length > 0, disabledReason: skipped.length ? "Select devices and blocks only" : "Select two or more devices", onClick: () => constraintActions.symmetric() },
      { type: "divider" },
      { label: "Clear layout intent", id: "intent-clear", danger: true, disabled: !constrained, disabledReason: "None of the selected devices has any", onClick: () => constraintActions.clearSelection() },
    ],
  };
}

/** For one part: its group and pair, to select or remove. Nothing when it has none. */
export function partIntentMenu(part: Part): MenuItem | null {
  const d = derived();
  if (!d) return null;
  const { groups, pairs } = constraintsOfPart(d.cell.layoutConstraints, part);
  if (!groups.length && !pairs.length) return null;
  return {
    label: "Layout intent",
    id: "layout-intent",
    submenu: [
      ...groups.map((g): MenuItem => ({ label: `Remove ${g.id}`, id: `intent-remove-${g.id}`, danger: true, title: `${PATTERN_LABEL[g.pattern]}: ${g.devices.join(", ")}`, onClick: () => constraintActions.remove(g.id) })),
      ...pairs.map((p): MenuItem => ({ label: p.partner ? `Remove pair with ${p.partner}` : "Remove from the axis", id: `intent-unpair-${p.id}`, danger: true, onClick: () => constraintActions.leave(p.constraint.id, p.partner ? [p.id, p.partner] : [p.id]) })),
    ],
  };
}

/** For a wire: its net's rule, in Properties (the wire alone selected, so Properties shows its net). */
export function netIntentMenu(net: Net | null, wireId: string): MenuItem | null {
  if ("error" in constraintNet(net)) return null;
  return {
    label: "Net rule…",
    id: "net-rule",
    title: "Width, shield and differential partner, in Properties",
    onClick: () => {
      actions.select([], [wireId]);
      panelActions.showProps(true);
    },
  };
}

/** Removes a net's rule and pairing (one undo step). */
export function removeNetRuleItem(net: Net | null): MenuItem | null {
  const which = constraintNet(net);
  if ("error" in which) return null;
  const d = derived();
  if (!netConstraintOf(d?.cell.layoutConstraints, which.net) && !pairOf(d?.cell.layoutConstraints, which.net)) return null;
  return { label: "Remove net rule", id: "net-rule-remove", danger: true, onClick: () => constraintActions.setNetRule(which.net, { minWidthNm: null, shieldNet: null, partnerNet: null }) };
}

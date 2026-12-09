// The open cell's DRC waivers (core/drc-waivers.ts) for the layout canvas, the Verify tab and the
// context menus. Waiving or unwaiving is one undo step of the document.

import { drcWaiverKey, splitWaived, unwaive, waiveFindings, type DrcWaiver, type WaivableFinding } from "../../../core/drc-waivers.ts";
import { actions, currentCell, useApp } from "../store.ts";

const NONE: DrcWaiver[] = [];

/** The open cell's waivers (a stable empty list when there are none). */
export function useDrcWaivers(): DrcWaiver[] {
  return useApp((s) => currentCell(s)?.drcWaivers ?? NONE);
}

export function drcWaiversNow(): DrcWaiver[] {
  return currentCell(useApp.getState())?.drcWaivers ?? NONE;
}

function put(next: DrcWaiver[]) {
  actions.edit((c) => {
    if (next.length) return { ...c, drcWaivers: next };
    const { drcWaivers: _w, ...rest } = c;
    return rest;
  });
}

export const drcWaiverActions = {
  /** Waives the findings; says what happened. */
  waive(findings: WaivableFinding[], reason?: string) {
    const placed = findings.filter((f) => drcWaiverKey(f));
    if (!placed.length) {
      actions.toast("This finding has no place in the layout, so it cannot be waived. Fix it, or rerun the check.");
      return;
    }
    const before = drcWaiversNow();
    const next = waiveFindings(before, placed, reason);
    if (next.length === before.length) return;
    put(next);
    actions.toast(`Waived ${next.length - before.length} finding${next.length - before.length === 1 ? "" : "s"}. Verify lists ${next.length === 1 ? "it" : "them"} under Waived, to unwaive.`);
  },
  unwaive(keys: string[]) {
    const before = drcWaiversNow();
    const next = unwaive(before, keys);
    if (next.length !== before.length) put(next);
  },
  unwaiveFinding(f: WaivableFinding) {
    const k = drcWaiverKey(f);
    if (k) drcWaiverActions.unwaive([k]);
  },
};

export { splitWaived, drcWaiverKey };

// Which cells' layouts an AI agent's proposal changes, and what the change does: the layout
// diff (core/layout-diff.ts) of each such cell, for the badge in the review dock's Proposals tab.
// Pure: no React, no store.

import { diffLayouts, type LayoutCell, type LayoutDiff } from "../../../core/layout.ts";
import { toCircuit } from "../../../core/model/circuit.ts";
import type { Cell, Project } from "../../../core/model/types.ts";
import type { Pdk } from "../../../core/pdk.ts";

export interface ProposalLayoutDiff {
  cellId: string;
  cellName: string;
  diff: LayoutDiff;
}

const empty = (l: LayoutCell): LayoutCell => ({ ...l, shapes: [], labels: [], pins: [], devices: [], terminals: [], refs: undefined, library: undefined, layoutConstraints: undefined });
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function circuitOf(cell: Cell, pdk: Pdk, project: Project) {
  try {
    return toCircuit(cell, { pdk, project }).circuit;
  } catch {
    return undefined;
  }
}

/** The layout diff of every cell whose layout or layout constraints the proposal changes. */
export function proposalLayoutDiffs(base: Project, proposed: Project, pdk: Pdk | null, opts: { pex?: boolean } = {}): ProposalLayoutDiff[] {
  const out: ProposalLayoutDiff[] = [];
  for (const cell of proposed.cells) {
    const old = base.cells.find((c) => c.id === cell.id);
    if (same(old?.layout, cell.layout) && same(old?.layoutConstraints, cell.layoutConstraints)) continue;
    const ref = cell.layout ?? old?.layout;
    if (!ref) continue;
    const circuit = pdk ? circuitOf(cell, pdk, proposed) : undefined;
    const before = old ? (pdk ? circuitOf(old, pdk, base) : undefined) : undefined;
    const diff = diffLayouts(old?.layout ?? empty(ref), cell.layout ?? empty(ref), {
      ...(pdk && circuit ? { circuit, env: { pdk }, ...(before ? { beforeCircuit: before } : {}) } : {}),
      beforeConstraints: old?.layoutConstraints ?? old?.layout?.layoutConstraints,
      afterConstraints: cell.layoutConstraints ?? cell.layout?.layoutConstraints,
      pex: opts.pex ?? true,
    });
    out.push({ cellId: cell.id, cellName: cell.name, diff });
  }
  return out;
}

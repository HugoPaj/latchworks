// What the actions share: the schematic's circuit, writing a layout with its undo step
// (`putLayout`, `applyEdit`), errors, nets and the selection at a point, placed cells and the
// generator's options. Import from model/layout-store.ts, never from this file.

import { markNet, type MarkedNet, generateLayoutFromCell, layoutExtentProblem, LAYERS, type Box, type Extraction, type GenerateOptions, type LayerName, type LayoutCell, type LayoutRef } from "../../../../core/layout.ts";
import { selectionItems, type EditResult, type LayoutItem } from "../../../../core/layout-edit.ts";
import { updateSubcell } from "../../../../core/layout-hierarchy.ts";
import { pushLayoutHistory } from "../layout-history.ts";
import { backAnnotatePorts, observedNets, type PexOptions, type PexResult } from "../../../../core/pex.ts";
import type { Circuit } from "../../../../core/netlist.ts";
import { runAnalyses } from "../run.ts";
import { contextOf, measureAll, sourcesOf } from "../specs.ts";
import { useSpecs } from "../../specs-run.ts";
import { actions, currentCell, derived, useApp } from "../../store.ts";
import { cellSpicePorts, layoutCircuit, toCircuit } from "../../../../core/model/circuit.ts";
import type { Cell } from "../../../../core/model/types.ts";
import { type LayoutPt, type LayoutState, get, set, useLayout } from "./state.ts";
import { currentLayout } from "./project-sync.ts";
import { extractPex, layoutExtraction } from "./worker-sync.ts";
import { layoutActions } from "../layout-store.ts";
import { projectMacroLayouts } from "../macros.ts";
import { backend } from "../../bridge.ts";
import { pcellsToFetch, preparePcells } from "../pcells.ts";
import { forgetPcellFailures } from "../../../../core/pcell.ts";

export const clean = (m: Record<string, number | null>) => Object.fromEntries(Object.entries(m).filter(([, v]) => typeof v === "number" && Number.isFinite(v))) as Record<string, number>;

/** What a post-layout spec run needs: the cell, its circuit, the extraction and a measuring run. */
export async function postLayoutPrep(mode: PexOptions["mode"] = "lumped") {
  const layout = currentLayout();
  if (!layout) {
    actions.toast("Generate or draw this cell's layout first (Layout, Generate), then run the specs with its parasitics.");
    return null;
  }
  let prep;
  try {
    prep = schematicCircuit();
  } catch (e) {
    fail(e);
    return null;
  }
  const { cell, env, circuit: drawn } = prep;
  // The extraction is of the schematic the layout was drawn from; the runs simulate the cell's
  // own circuit (its blocks on the views it names) with the extraction swapped in.
  const circuit = toCircuit(cell, env).circuit;
  const ms = cell.specs?.measurements ?? [];
  if (!ms.length) {
    actions.toast("This cell has no specs to measure. Add measurements in the Specs panel, then run them with the parasitics.");
    return null;
  }
  // Extracted afresh: the layout may have been edited since the last extraction.
  let pex: PexResult;
  try {
    // The cell's ports and every net the test bench drives or loads.
    pex = await extractPex(drawn, layout, env.pdk, { ports: backAnnotatePorts(circuit, { observe: observedNets(ms) }), name: pexName(cell), mode });
    useLayout.setState({ pex });
  } catch (e) {
    fail(e);
    return null;
  }
  const measure = async (c: Circuit | null): Promise<Record<string, number | null>> => {
    const out = await runAnalyses(cell, env, { corner: env.project.corner, ...(c ? { transform: () => c } : {}) });
    if (!out.ok) throw new Error(out.message);
    const m = measureAll(ms, contextOf(out.plots, cell.sim, sourcesOf(cell, env)));
    return Object.fromEntries(ms.map((x) => [x.name, m[x.id]?.value ?? null]));
  };
  return { cell, env, circuit, pex, measure };
}

export const pexName = (cell: Cell) => `${cell.name.replace(/[^A-Za-z0-9_]/g, "_")}_pex`;

/** The open cell's circuit as its layout is drawn and checked: every block on its schematic (`layoutCircuit`). */
export function schematicCircuit() {
  const d = derived();
  if (!d) throw new Error("Open a schematic first.");
  return { ...layoutCircuit(d.cell, d.env), cell: d.cell, env: d.env };
}

export function putLayout(layout: LayoutCell, record = true, id = useApp.getState().cellId) {
  const s = get();
  const prev = s.layouts[id];
  if (prev === layout) return;
  set({
    layouts: { ...s.layouts, [id]: layout },
    ...(record ? pushLayoutHistory(s, id, prev) : {}),
  });
  actions.setCellLayout(id, layout);
}

export function fail(e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  set({ error: message });
  actions.toast(message);
}

export const boxOf = (ids: string[], layout: LayoutCell): Box | null => {
  const shapes = layout.shapes.filter((s) => ids.includes(s.id));
  if (!shapes.length) return null;
  return {
    x1: Math.min(...shapes.map((s) => s.x1)),
    y1: Math.min(...shapes.map((s) => s.y1)),
    x2: Math.max(...shapes.map((s) => s.x2)),
    y2: Math.max(...shapes.map((s) => s.y2)),
  };
};

/**
 * Runs one editing operation on the open layout as a single undoable step: records history,
 * selects what it made (or keeps the selection), clears the stale LVS result and re-runs live DRC.
 * An operation that throws shows its message (which says what to do) instead.
 */
export function applyEdit(
  fn: (layout: LayoutCell) => LayoutCell | EditResult,
  opts: {
    select?: "added" | "keep";
    /** Says nothing when there is no layout, and leaves the last error shown (moving, turning or mirroring a device, routing). */
    quiet?: boolean;
    /** How a refused edit is reported: `fail` (the error line and a toast, the default) or a toast alone. */
    onError?: "fail" | "toast";
  } = {},
): boolean {
  const layout = currentLayout();
  if (!layout) {
    if (!opts.quiet) actions.toast("Generate the layout first (Layout tab, Generate), then edit it.");
    return false;
  }
  try {
    const out = fn(layout);
    const next = "layout" in out && "added" in out ? out.layout : (out as LayoutCell);
    if (next === layout) return false;
    // Typed coordinates past any die (a move of 1e300) are refused here, before the DRC and the worker step over them.
    const far = layoutExtentProblem(next);
    if (far) throw new Error(far);
    putLayout(next);
    const added = "added" in out ? (out as EditResult).added : null;
    set({ lvs: null, ...(opts.quiet ? {} : { error: null }), ...(opts.select !== "keep" && added?.length ? { selected: added, selectedInstance: null } : {}) });
    if (get().liveDrc) layoutActions.runDrcNow();
    return true;
  } catch (e) {
    if (opts.onError === "toast") actions.toast((e as Error).message);
    else fail(e);
    return false;
  }
}

/** The net already on `layer` at a point (a generated name like net3 counts as none). */
export function netAt(layout: LayoutCell, p: LayoutPt, layers: LayerName[]): string | undefined {
  const { ex } = layoutExtraction(layout);
  const hit = ex.pieces.find((q) => layers.includes(q.layer) && p.x >= q.box.x1 && p.x <= q.box.x2 && p.y >= q.box.y1 && p.y <= q.box.y2);
  return hit && !/^net\d+$/.test(hit.net) ? hit.net : undefined;
}

/** The topmost routing conductor at a point (a terminal's own layer first), and its named net. */
export function layerAndNetAt(layout: LayoutCell, p: LayoutPt, layers?: LayerName[]): { layer?: LayerName; net?: string } {
  const term = layout.terminals.find((t) => Math.abs(t.x - p.x) <= layout.lambda && Math.abs(t.y - p.y) <= layout.lambda && (!layers || layers.includes(t.layer)));
  if (term) return { layer: term.layer, net: term.net };
  const { ex } = layoutExtraction(layout);
  const order = LAYERS.map((l) => l.name);
  const hit = ex.pieces
    .filter((q) => (layers ? layers.includes(q.layer) : q.layer !== "NWELL" && q.layer !== "DIFF") && !q.channel && p.x >= q.box.x1 && p.x <= q.box.x2 && p.y >= q.box.y1 && p.y <= q.box.y2)
    .sort((a, b) => order.indexOf(b.layer) - order.indexOf(a.layer))[0];
  if (!hit) return {};
  const net = /^net\d+$/.test(hit.net) ? undefined : hit.net.replace(/#\d+$/, "");
  return { layer: hit.layer, ...(net ? { net } : {}) };
}

/** The marked nets traced through the open layout (Mark Net), each with its colour. */
export function markedNets(layout: LayoutCell | null, marked: { net: string; color: string }[], extraction?: Extraction): (MarkedNet & { color: string })[] {
  if (!layout || !marked.length) return [];
  const ex = extraction ?? layoutExtraction(layout).ex;
  return marked.flatMap((m) => {
    const r = markNet(layout, m.net, ex);
    return r ? [{ ...r, color: m.color }] : [];
  });
}

/** The placed sub-cells selected: all of a multiple selection while it stands, else the one selected. */
export function selectedRefIds(s: Pick<LayoutState, "selected" | "selectedRef" | "selectedRefs" | "refsWith"> = get()): string[] {
  if (s.refsWith === s.selected && s.selectedRefs.length && (!s.selectedRef || s.selectedRefs.includes(s.selectedRef))) return s.selectedRefs;
  return s.selectedRef ? [s.selectedRef] : [];
}

/** What the selection stands for: drawn shapes, whole devices for any device shape selected, and placed sub-cells. */
export function selectedItems(s: LayoutState = get()): LayoutItem[] {
  const layout = currentLayout(s);
  if (!layout) return [];
  const refs = selectedRefIds(s).filter((id) => layout.refs?.some((r) => r.id === id));
  return [...selectionItems(layout, s.selected, s.selectedInstance && !s.selected.length ? [s.selectedInstance] : []), ...refs.map((id) => ({ kind: "ref" as const, id }))];
}

/**
 * The project cell a placed sub-cell stands for: the one it was placed from, else the
 * schematic block of the same instance name (X1, or X_0 of an iterated X<3:0>).
 */
export function placedCellId(cell: Cell | null | undefined, ref: LayoutRef): string | null {
  if (ref.source) return ref.source;
  const part = cell?.parts.find((p) => p.kind === "block" && (p.name === ref.id || ref.id.startsWith(`${p.name.replace(/<.*$/, "")}_`)));
  return part?.cell ?? null;
}

/** The generator's options for a cell: the workspace's settings, the cell's ports and its layout constraints. */
export function generateOptionsFor(cell: Cell, extraPorts: string[] = []): GenerateOptions {
  const g = get().gen;
  // The cell's pins under their netlist names (a bus bit by bit), as the circuit's nets are.
  const ports = [...new Set([...cellSpicePorts(cell), ...extraPorts])];
  const wiring = g.wiring ?? (g.route ? "full" : "no-channel");
  // The project's hardened macros: a block of one is placed as the macro, reached from outside its keep-out.
  const pdk = derived()?.env.pdk;
  const macros = pdk ? projectMacroLayouts(useApp.getState().project, pdk).cells : {};
  return { ...(Object.keys(macros).length ? { blockLayouts: macros } : {}), addDummies: g.addDummies, guardRings: g.guardRings, route: wiring === "full", ...(wiring !== "full" ? { wiring } : {}), ...(g.diffusion && g.diffusion !== "shared" ? { diffusion: g.diffusion } : {}), ...(g.bodyTies === false ? { bodyTies: false } : {}), ...(g.placement === "schematic" ? { placement: "schematic" as const } : {}), matchPairs: g.matchPairs || false, name: cell.name, ...(g.pcells ? { pcells: true } : {}), ...(ports.length ? { ports } : {}), ...(g.floorplan ? { floorplan: g.floorplan } : {}), ...(cell.layoutConstraints?.length ? { layoutConstraints: cell.layoutConstraints } : {}) };
}

/**
 * Fetches from the backend the foundry PCell cells the cell's devices need and the window lacks
 * (core/pcell.ts), so `generateFor` places them; one it cannot get is drawn by Latchworks, with a
 * note. Null when there is nothing to fetch, so generating stays synchronous. Never rejects.
 */
export function fetchPcellsFor(cell: Cell, layout?: LayoutCell | null): Promise<void> | null {
  const d = derived();
  // Asked when Foundry PCells is on, or when the layout being updated already places one (the
  // update keeps drawing its devices by their PCell).
  const placesPcell = !!layout && (layout.refs ?? []).some((r) => layout.library?.[r.cell]?.foundry?.pcell);
  if (!(get().gen.pcells || placesPcell) || !d || !Object.keys(d.env.pdk.layout?.pcellLibraries ?? {}).length) return null;
  const circuit = layoutCircuit(cell, d.env).circuit;
  forgetPcellFailures(d.env.pdk.id);
  if (!pcellsToFetch(d.env.pdk, circuit)) return null;
  return (async () => {
    const api = await backend();
    const notes = await preparePcells(d.env.pdk, circuit, (o) => api.pcells(d.env.pdk.id, o), useApp.getState().dir);
    for (const n of notes) actions.toast(n);
  })();
}

/** The layout of a cell generated from its own schematic (with the workspace's options). */
export function generateFor(cell: Cell, extraPorts: string[] = []): LayoutCell {
  const d = derived();
  if (!d) throw new Error("Open a schematic first.");
  const opts = generateOptionsFor(cell, extraPorts);
  const layout = generateLayoutFromCell(layoutCircuit(cell, d.env).circuit, { pdk: d.env.pdk }, opts);
  // Placed blocks remember the cell they came from, for descending into them.
  return layout.refs ? { ...layout, refs: layout.refs.map((r) => { const src = placedCellId(cell, r); return src ? { ...r, source: src } : r; }) } : layout;
}

/** The parent with every placement of `childId` showing the child's current layout. */
export function withPlacedUpdated(parent: LayoutCell, parentCell: Cell | null | undefined, childId: string, child: LayoutCell): LayoutCell {
  let next = parent;
  for (const name of new Set((parent.refs ?? []).filter((r) => placedCellId(parentCell, r) === childId).map((r) => r.cell))) next = updateSubcell(next, { ...child, name });
  return next;
}

/** Nominal spec results of the current cell, by measurement name. */
export function specMetrics(): Record<string, number> | null {
  const cell = currentCell();
  const sp = useSpecs.getState();
  if (!cell || sp.cellId !== cell.id) return null;
  const run = sp.runs.find((r) => r.nominal && r.status === "ok") ?? sp.runs.find((r) => r.status === "ok");
  if (!run) return null;
  const out: Record<string, number> = {};
  for (const m of cell.specs?.measurements ?? []) {
    const v = run.values[m.id];
    if (typeof v === "number" && Number.isFinite(v)) out[m.name] = v;
  }
  return Object.keys(out).length ? out : null;
}

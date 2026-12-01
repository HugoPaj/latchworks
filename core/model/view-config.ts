// The hierarchy's view configuration, as in an ADE "config view": which view each block is
// simulated with (its schematic, the built-in extraction, the foundry extraction or a
// behavioural model), chosen per instance or per cell from one table, without editing the
// schematic. Applying a configuration gives the cell and project to netlist with: each
// block part's `view` set to the chosen view's id (core/model/circuit.ts then netlists that
// view's subcircuit). Pure.

import type { Cell, CellView, Project } from "./types.ts";

export type ViewChoice = "schematic" | "extracted-builtin" | "extracted-signoff" | "behavioral";

export const VIEW_CHOICES: ViewChoice[] = ["schematic", "extracted-builtin", "extracted-signoff", "behavioral"];

export const VIEW_CHOICE_LABEL: Record<ViewChoice, string> = {
  schematic: "Schematic",
  "extracted-builtin": "Extracted (built-in PEX)",
  "extracted-signoff": "Extracted (foundry PEX)",
  behavioral: "Behavioural",
};

/** View ids the extractions are stored under (`CellView.id`). */
export const BUILTIN_PEX_VIEW = "extracted";
export const SIGNOFF_PEX_VIEW_ID = "extracted-signoff";

/**
 * A configuration: keys `inst:<instance name>` (a block instance of the configured cell) or
 * `cell:<cell id>` (every instance of that cell anywhere below); an instance's own entry wins.
 */
export type ViewConfig = Record<string, ViewChoice>;

/** The view of `child` a choice stands for, or null when the cell has no such view. */
export function viewFor(child: Cell, choice: ViewChoice): CellView | "schematic" | null {
  if (choice === "schematic") return "schematic";
  const views = child.views ?? [];
  if (choice === "extracted-builtin") return views.find((v) => v.id === BUILTIN_PEX_VIEW) ?? views.find((v) => v.kind === "extracted" && v.id !== SIGNOFF_PEX_VIEW_ID) ?? null;
  if (choice === "extracted-signoff") return views.find((v) => v.id === SIGNOFF_PEX_VIEW_ID) ?? null;
  return views.find((v) => v.kind === "behavioral") ?? null;
}

/** The choices a cell offers (schematic always). */
export function availableChoices(child: Cell): ViewChoice[] {
  return VIEW_CHOICES.filter((c) => viewFor(child, c) !== null);
}

/** Which choice a view id is ("schematic" when absent or unknown). */
export function choiceOfView(child: Cell, viewId: string | undefined): ViewChoice {
  if (!viewId || viewId === "schematic") return "schematic";
  const v = child.views?.find((x) => x.id === viewId);
  if (!v) return "schematic";
  if (v.id === SIGNOFF_PEX_VIEW_ID) return "extracted-signoff";
  if (v.kind === "behavioral") return "behavioral";
  return "extracted-builtin";
}

export interface BlockViewRow {
  /** Part id and instance name in the configured cell. */
  part: string;
  instance: string;
  cellId: string;
  cellName: string;
  /** The view the schematic itself has set. */
  drawn: ViewChoice;
  /** The view the configuration gives (the drawn one when it says nothing). */
  choice: ViewChoice;
  /** Where the choice comes from. */
  from: "instance" | "cell" | "schematic";
  available: ViewChoice[];
}

/** One row per block instance of `cell`, with its configured view. */
export function blockViewRows(cell: Cell, project: Pick<Project, "cells">, config: ViewConfig = {}): BlockViewRow[] {
  const rows: BlockViewRow[] = [];
  for (const p of cell.parts) {
    if (p.kind !== "block" || !p.cell) continue;
    const child = project.cells.find((c) => c.id === p.cell);
    if (!child) continue;
    const drawn = choiceOfView(child, p.view);
    const own = config[`inst:${p.name}`], byCell = config[`cell:${child.id}`];
    const choice = own ?? byCell ?? drawn;
    rows.push({ part: p.id, instance: p.name, cellId: child.id, cellName: child.name, drawn, choice, from: own ? "instance" : byCell ? "cell" : "schematic", available: availableChoices(child) });
  }
  return rows;
}

export interface AppliedViewConfig {
  cell: Cell;
  project: Project;
  /** Instances whose chosen view their cell does not have (they keep the schematic's view). */
  missing: { instance: string; cell: string; choice: ViewChoice }[];
}

/**
 * The cell and project with the configuration applied: `inst:` entries on the configured cell's
 * own block parts, `cell:` entries on every block part (in every cell) that places that cell.
 */
export function applyViewConfig(cell: Cell, project: Project, config: ViewConfig): AppliedViewConfig {
  const missing: AppliedViewConfig["missing"] = [];
  const byId = new Map(project.cells.map((c) => [c.id, c]));
  const setParts = (c: Cell, top: boolean): Cell => {
    let changed = false;
    const parts = c.parts.map((p) => {
      if (p.kind !== "block" || !p.cell) return p;
      const child = byId.get(p.cell);
      if (!child) return p;
      const choice = (top ? config[`inst:${p.name}`] : undefined) ?? config[`cell:${child.id}`];
      if (!choice) return p;
      const v = viewFor(child, choice);
      if (!v) {
        missing.push({ instance: top ? p.name : `${c.name}/${p.name}`, cell: child.name, choice });
        return p;
      }
      const view = v === "schematic" ? undefined : v.id;
      if ((p.view ?? undefined) === view || (!p.view && view === undefined)) return p;
      changed = true;
      const { view: _old, ...rest } = p;
      return view ? { ...rest, view } : rest;
    });
    return changed ? { ...c, parts } : c;
  };
  const anyCell = Object.keys(config).some((k) => k.startsWith("cell:"));
  const cells = anyCell ? project.cells.map((c) => (c.id === cell.id ? c : setParts(c, false))) : project.cells;
  // On the configured cell an instance's own entry wins over its cell's.
  const top = setParts(cell, true);
  return { cell: top, project: { ...project, cells: cells.map((c) => (c.id === cell.id ? top : c)) }, missing };
}

/** One-line description of a configuration for the panels ("2 of 3 blocks extracted"). */
export function describeViewConfig(rows: BlockViewRow[]): string {
  if (!rows.length) return "This cell places no blocks.";
  const counts = new Map<ViewChoice, number>();
  for (const r of rows) counts.set(r.choice, (counts.get(r.choice) ?? 0) + 1);
  return VIEW_CHOICES.filter((c) => counts.get(c)).map((c) => `${counts.get(c)} ${VIEW_CHOICE_LABEL[c].toLowerCase()}`).join(", ");
}

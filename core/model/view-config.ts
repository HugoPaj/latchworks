// The hierarchy's view configuration, as in an ADE "config view": which view each block is
// simulated with (its schematic, the built-in extraction, the foundry extraction, a behavioural
// model, a SPICE .subckt, or any other view the cell has), chosen per instance or per cell from
// one table, without editing the schematic. Each testbench saves its own (`Testbench.viewConfig`,
// `Cell.viewConfig` for the active one). Applying a configuration gives the cell and project to
// netlist with: each block part's `view` set to the chosen view's id (core/model/circuit.ts then
// netlists that view's subcircuit). Pure.
//
// A choice is either one of the named choices kept from before views had ids of their own
// ("schematic", "extracted-builtin", "extracted-signoff", "behavioral") or a view's own id
// (`CellView.id`), so several views of one kind (two behavioural models, a SPICE macromodel)
// are each selectable.

import { defaultCellView, hasSchematic, VIEW_KIND_TAG } from "./cell-views.ts";
import type { Cell, CellView, Part, Project } from "./types.ts";

/** The named choices; any other string is a view id. */
export type NamedViewChoice = "schematic" | "extracted-builtin" | "extracted-signoff" | "behavioral";
export type ViewChoice = NamedViewChoice | (string & {});

export const VIEW_CHOICES: NamedViewChoice[] = ["schematic", "extracted-builtin", "extracted-signoff", "behavioral"];

export const VIEW_CHOICE_LABEL: Record<NamedViewChoice, string> = {
  schematic: "Schematic",
  "extracted-builtin": "Extracted (built-in PEX)",
  "extracted-signoff": "Extracted (foundry PEX)",
  behavioral: "Behavioural",
};

const isNamed = (c: string): c is NamedViewChoice => (VIEW_CHOICES as string[]).includes(c);

/** View ids the extractions are stored under (`CellView.id`). */
export const BUILTIN_PEX_VIEW = "extracted";
export const SIGNOFF_PEX_VIEW_ID = "extracted-signoff";

/**
 * A configuration: keys `inst:<instance name>` (a block instance of the configured cell) or
 * `cell:<cell id>` (every instance of that cell anywhere below); an instance's own entry wins.
 */
export type ViewConfig = Record<string, ViewChoice>;

/** A configuration read from a file or the shared document: string entries under `inst:` / `cell:` keys only; undefined when none is left. */
export function sanitizeViewConfig(raw: unknown): ViewConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: ViewConfig = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (/^(inst|cell):\S/.test(k) && typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

/** True when the configuration sets nothing. */
export const isEmptyViewConfig = (c: ViewConfig | undefined | null): boolean => !c || Object.keys(c).length === 0;

/** The choice that stands for a view: the extractions keep their named choices, any other view its id. */
export function choiceOf(view: CellView): ViewChoice {
  if (view.id === SIGNOFF_PEX_VIEW_ID) return "extracted-signoff";
  if (view.id === BUILTIN_PEX_VIEW) return "extracted-builtin";
  return view.id;
}

/** The view of `child` a choice stands for, or null when the cell has no such view. */
export function viewFor(child: Cell, choice: ViewChoice): CellView | "schematic" | null {
  if (choice === "schematic") return hasSchematic(child) || !child.views?.length ? "schematic" : null;
  const views = child.views ?? [];
  const exact = views.find((v) => v.id === choice);
  if (exact) return exact;
  if (choice === "extracted-builtin") return views.find((v) => v.id === BUILTIN_PEX_VIEW) ?? views.find((v) => v.kind === "extracted" && v.id !== SIGNOFF_PEX_VIEW_ID) ?? null;
  if (choice === "extracted-signoff") return null;
  if (choice === "behavioral") return views.find((v) => v.kind === "behavioral") ?? null;
  return null;
}

export interface ViewOption {
  choice: ViewChoice;
  label: string;
  /** The view's kind; "schematic" for the schematic. */
  kind: CellView["kind"] | "schematic";
}

/** The label of a choice on a cell ("Schematic", "Extracted (built-in PEX)", "fast_model (RTL)"). */
export function viewChoiceLabel(child: Cell | undefined, choice: ViewChoice): string {
  const v = child?.views?.find((x) => x.id === choice);
  if (v && !isNamed(v.id) && v.id !== BUILTIN_PEX_VIEW) return `${v.name} (${VIEW_KIND_TAG[v.kind]})`;
  if (isNamed(choice)) return VIEW_CHOICE_LABEL[choice];
  return v ? `${v.name} (${VIEW_KIND_TAG[v.kind]})` : choice;
}

/** Every view a cell offers, the schematic first when it has one, each once. */
export function availableViewOptions(child: Cell): ViewOption[] {
  const out: ViewOption[] = [];
  if (viewFor(child, "schematic")) out.push({ choice: "schematic", label: VIEW_CHOICE_LABEL.schematic, kind: "schematic" });
  for (const v of child.views ?? []) {
    const choice = choiceOf(v);
    if (out.some((o) => o.choice === choice)) continue;
    out.push({ choice, label: viewChoiceLabel(child, choice), kind: v.kind });
  }
  return out;
}

/** The choices a cell offers (the schematic when it has one, and every view). */
export function availableChoices(child: Cell): ViewChoice[] {
  return availableViewOptions(child).map((o) => o.choice);
}

/** Which choice a view id is: "schematic" when absent or unknown (a cell without a schematic: its default view). */
export function choiceOfView(child: Cell, viewId: string | undefined): ViewChoice {
  const v = viewId && viewId !== "schematic" ? child.views?.find((x) => x.id === viewId) : undefined;
  if (v) return choiceOf(v);
  const fallback = defaultCellView(child);
  return fallback ? choiceOf(fallback) : "schematic";
}

/** The choice the configuration gives a block part of the configured cell (`top`) or of a cell below it, if any. */
export function configuredChoice(part: Pick<Part, "name" | "cell">, config: ViewConfig | undefined, top = true): ViewChoice | undefined {
  if (!config || !part.cell) return undefined;
  return (top ? config[`inst:${part.name}`] : undefined) ?? config[`cell:${part.cell}`];
}

/** The view a block part is simulated with, configuration included: the CellView, or null for the schematic. */
export function effectiveBlockView(part: Pick<Part, "name" | "cell" | "view">, child: Cell, config?: ViewConfig, top = true): CellView | null {
  const chosen = configuredChoice(part, config, top);
  const v = chosen ? viewFor(child, chosen) : null;
  if (v && v !== "schematic") return v;
  if (v === "schematic") return null;
  const own = part.view && part.view !== "schematic" ? child.views?.find((x) => x.id === part.view) : undefined;
  return own ?? defaultCellView(child) ?? null;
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
  /** The available choices with their labels. */
  options: ViewOption[];
  /** The chosen view's label. */
  label: string;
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
    const options = availableViewOptions(child);
    rows.push({ part: p.id, instance: p.name, cellId: child.id, cellName: child.name, drawn, choice, from: own ? "instance" : byCell ? "cell" : "schematic", available: options.map((o) => o.choice), options, label: viewChoiceLabel(child, choice) });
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
export function applyViewConfig(cell: Cell, project: Project, config: ViewConfig | undefined): AppliedViewConfig {
  const missing: AppliedViewConfig["missing"] = [];
  if (isEmptyViewConfig(config)) return { cell, project, missing };
  const cfg = config!;
  const byId = new Map(project.cells.map((c) => [c.id, c]));
  const setParts = (c: Cell, top: boolean): Cell => {
    let changed = false;
    const parts = c.parts.map((p) => {
      if (p.kind !== "block" || !p.cell) return p;
      const child = byId.get(p.cell);
      if (!child) return p;
      const choice = configuredChoice(p, cfg, top);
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
  const anyCell = Object.keys(cfg).some((k) => k.startsWith("cell:"));
  const cells = anyCell ? project.cells.map((c) => (c.id === cell.id ? c : setParts(c, false))) : project.cells;
  // On the configured cell an instance's own entry wins over its cell's.
  const top = setParts(cell, true);
  return { cell: top, project: { ...project, cells: cells.map((c) => (c.id === cell.id ? top : c)) }, missing };
}

/** The cell and environment a run netlists: the cell's saved view configuration (its active testbench's) applied. */
export function configuredForRun<E extends { project: Project }>(cell: Cell, env: E): { cell: Cell; env: E; missing: AppliedViewConfig["missing"] } {
  if (isEmptyViewConfig(cell.viewConfig)) return { cell, env, missing: [] };
  const applied = applyViewConfig(cell, env.project, cell.viewConfig);
  return { cell: applied.cell, env: { ...env, project: applied.project }, missing: applied.missing };
}

/** One-line description of a configuration for the panels ("2 of 3 blocks extracted"). */
export function describeViewConfig(rows: BlockViewRow[]): string {
  if (!rows.length) return "This cell places no blocks.";
  const counts = new Map<string, { n: number; rank: number }>();
  rows.forEach((r, i) => {
    const label = r.label ?? (isNamed(r.choice) ? VIEW_CHOICE_LABEL[r.choice] : r.choice);
    const rank = isNamed(r.choice) ? VIEW_CHOICES.indexOf(r.choice) : VIEW_CHOICES.length + i;
    const was = counts.get(label);
    counts.set(label, { n: (was?.n ?? 0) + 1, rank: Math.min(was?.rank ?? rank, rank) });
  });
  return [...counts.entries()].sort((a, b) => a[1].rank - b[1].rank).map(([label, { n }]) => `${n} ${label.toLowerCase()}`).join(", ");
}

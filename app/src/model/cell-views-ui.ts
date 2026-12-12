// What the Browser shows of a cell's views (schematic, symbol, layout, every CellView) and what the
// view editor says about a view's ports. Pure, so the rows and the copy are tested without a window.

import { defaultCellView, hasSchematic, portSourceOf, PORT_SOURCE_LABEL, VIEW_KIND_TAG, viewPortSync } from "../../../core/model/cell-views.ts";
import { cellPorts } from "../../../core/model/symbols.ts";
import type { Cell, CellView } from "../../../core/model/types.ts";
import type { LayoutCell } from "../../../core/layout-types.ts";

export type CellViewRowKind = "schematic" | "symbol" | "layout" | "view";

export interface CellViewRow {
  /** Stable key: the kind, or `view:<id>`. */
  key: string;
  kind: CellViewRowKind;
  name: string;
  detail: string;
  /** The CellView's id (kind "view"). */
  viewId?: string;
  viewKind?: CellView["kind"];
  /** A block placing the cell netlists this one when it names no view. */
  isDefault?: boolean;
}

/** True when the Browser lists a Schematic row: a cell that has one, or has nothing else to stand for it. */
export function showsSchematic(cell: Cell): boolean {
  return hasSchematic(cell) || (!cell.layout && !cell.views?.length);
}

/**
 * The devices a layout draws, down through the cells it places (a harness or pad ring places
 * the core as one cell): a placed cell with no devices of its own counts as one block.
 */
export function layoutDeviceCount(layout: LayoutCell, library: Record<string, LayoutCell> = layout.library ?? {}, depth = 0): number {
  let n = layout.devices.length;
  for (const ref of layout.refs ?? []) {
    const child = library[ref.cell] ?? layout.library?.[ref.cell];
    const inner = child && depth < 16 ? layoutDeviceCount(child, { ...library, ...(child.library ?? {}) }, depth + 1) : 0;
    n += inner || 1;
  }
  return n;
}

/** The rows under a cell in the Browser: Schematic, Symbol, Layout, then each view. */
export function cellViewRows(cell: Cell): CellViewRow[] {
  const rows: CellViewRow[] = [];
  const fallback = defaultCellView(cell);
  if (showsSchematic(cell)) {
    const n = cell.parts.length;
    rows.push({ key: "schematic", kind: "schematic", name: "Schematic", detail: n ? `${n} part${n === 1 ? "" : "s"}` : "empty", isDefault: !fallback });
  }
  rows.push({ key: "symbol", kind: "symbol", name: "Symbol", detail: cell.symbol ? (cell.symbol.preset ?? "custom") : "auto" });
  if (cell.layout) {
    const d = layoutDeviceCount(cell.layout);
    rows.push({ key: "layout", kind: "layout", name: "Layout", detail: d ? `${d} device${d === 1 ? "" : "s"}` : `${cell.layout.shapes.length} shapes` });
  }
  for (const v of cell.views ?? []) rows.push({ key: `view:${v.id}`, kind: "view", name: v.name || v.id, detail: VIEW_KIND_TAG[v.kind], viewId: v.id, viewKind: v.kind, isDefault: fallback?.id === v.id });
  return rows;
}

/** The compact tags a collapsed cell shows ("SCH", "LAY", "RTL", "SPICE", "PEX"), each once. */
export function cellViewTags(cell: Cell): string[] {
  const tags: string[] = [];
  if (hasSchematic(cell)) tags.push("SCH");
  if (cell.layout) tags.push("LAY");
  for (const v of cell.views ?? []) if (!tags.includes(VIEW_KIND_TAG[v.kind])) tags.push(VIEW_KIND_TAG[v.kind]);
  return tags;
}

/** One line on a view's ports against the cell's: in sync, or which are missing or extra. */
export function viewPortLine(cell: Cell, view: CellView): { ok: boolean; text: string } {
  const ports = cellPorts(cell).map((p) => p.name);
  const s = viewPortSync(view, ports);
  if (s.error) return { ok: false, text: `The ${view.kind === "behavioral" ? "module" : ".subckt"} cannot be read: ${s.error}` };
  if (!s.ports.length) return { ok: false, text: view.kind === "behavioral" ? "No module ports found. Declare the module with its inputs and outputs." : "No .subckt line found. Start the view with .subckt <name> <ports…>." };
  const source = portSourceOf(cell);
  if (source === "verilog" || source === "spice") {
    const own = cell.views?.find((v) => (source === "verilog" ? v.kind === "behavioral" : v.kind !== "behavioral"));
    if (own?.id === view.id) return { ok: true, text: `${s.ports.length} port${s.ports.length === 1 ? "" : "s"}; the cell takes its ports from this view.` };
  }
  if (!s.missing.length && !s.extra.length) return { ok: true, text: `${s.ports.length} port${s.ports.length === 1 ? "" : "s"}, in sync with the cell's ${PORT_SOURCE_LABEL[source]}.` };
  const parts = [s.missing.length ? `missing ${s.missing.join(", ")}` : "", s.extra.length ? `not in the cell: ${s.extra.join(", ")}` : ""].filter(Boolean);
  return { ok: false, text: `Ports differ from the cell's ${PORT_SOURCE_LABEL[source]}: ${parts.join("; ")}. Blocks connect by name, so rename them to match.` };
}

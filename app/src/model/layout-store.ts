// Layout workspace state: one LayoutCell per schematic cell, interactive editing tools
// (select, move, route, ruler, rect), undo/redo history, live DRC / LVS / PEX results,
// and Virtuoso XL cross-probing with the schematic and waveforms.
//
// This is the layout store's entry: it composes the actions of layout-store/*-actions.ts into
// `layoutActions` and re-exports the state (layout-store/state.ts), the project's layouts
// (layout-store/project-sync.ts), the worker's extraction and DRC (layout-store/worker-sync.ts)
// and the helpers the actions share (layout-store/helpers.ts). Import from here; the action
// modules import `layoutActions` back from this file (only when called).

import { viewActions } from "./layout-store/view-actions.ts";
import { editActions } from "./layout-store/edit-actions.ts";
import { routeActions } from "./layout-store/route-actions.ts";
import { signoffPexActions } from "./layout-store/signoff-pex-actions.ts";
import { hierarchyActions } from "./layout-store/hierarchy-actions.ts";
import { chipActions } from "./layout-store/chip-actions.ts";

export {
  MARK_COLORS,
  ROUTE_MODES,
  layoutPointer,
  useLayout,
  type LayerPreset,
  type LayoutDrawer,
  type LayoutDrawOptions,
  type LayoutGenOptions,
  type LayoutPt,
  type LayoutRuler,
  type LayoutState,
  type LayoutTool,
  type LiveAnalysis,
  type RouteMode,
  type SignoffResult,
  type SnapMode,
} from "./layout-store/state.ts";
export { canRedo, canUndo, currentLayout, hydrateLayouts, loadFoundryCells, placedMacroPrechecksOf, resetLayoutStore, syncLayoutsFromProject, withSupplyPins } from "./layout-store/project-sync.ts";
export { extractPex, layoutExtraction, liveAnalysis, requestAnalysis } from "./layout-store/worker-sync.ts";
export { applyEdit, fail, fetchPcellsFor, generateOptionsFor, layerAndNetAt, markedNets, placedCellId, postLayoutPrep, schematicCircuit, selectedItems, selectedRefIds } from "./layout-store/helpers.ts";

export const layoutActions = {
  ...viewActions,
  ...editActions,
  ...routeActions,
  ...signoffPexActions,
  ...hierarchyActions,
  ...chipActions,
};

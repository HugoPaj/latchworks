// Pure button-state helpers for the Layout ribbon, kept free of JSX so unit tests can import them.

import type { LayoutState } from "../model/layout-store.ts";

export const LAYOUT_TOOLS = new Set([
  "select",
  "move",
  "route",
  "ruler",
  "rect",
  "polygon",
  "path",
  "via",
  "tap",
  "stretch",
  "chop",
  "pin",
  "label",
  "marknet",
  "zoombox",
]);

export const LAYOUT_NO_LAYOUT_OK = new Set([
  "lay-generate",
  "lay-split",
  "lay-pre",
  "lay-pex-import",
  "lay-return",
]);

export function layoutDisabledReason(l: LayoutState, id: string, cellId: string, descended: boolean): string | undefined {
  const hasLayout = !!l.layouts[cellId];
  if (!LAYOUT_NO_LAYOUT_OK.has(id) && !hasLayout) return "Generate a layout first";
  if (id === "lay-rotate" || id === "lay-flip") {
    if (!l.selectedInstance && !l.selectedRef) return "Select a device or placed cell first";
  } else if (id.startsWith("lay-align-") || id.startsWith("lay-distribute-")) {
    if (l.selected.length === 0 && !l.selectedInstance && !l.selectedRef) return "Select two or more items first";
  } else if (id === "lay-array" || id === "lay-delete") {
    if (l.selected.length === 0 && !l.selectedRef) return "Select shapes or a placed cell first";
  } else if (id === "lay-undo" && (l.past[cellId]?.length ?? 0) === 0) return "Nothing to undo";
  else if (id === "lay-redo" && (l.future[cellId]?.length ?? 0) === 0) return "Nothing to redo";
  else if (id === "lay-clear-rulers" && l.rulers.length === 0) return "No rulers on the canvas";
  else if (id === "lay-descend" && !l.selectedRef) return "Select a placed sub-cell first";
  else if (id === "lay-return" && !descended && !l.foundryPeek) return "Not inside a sub-cell";
  else if (id === "lay-update-placed" && !l.layouts[cellId]?.refs?.length) return "No placed sub-cells in this layout";
  return undefined;
}

export function layoutButtonMask(l: LayoutState, id: string, cellId: string, descended: boolean): number {
  const active =
    (LAYOUT_TOOLS.has(id.slice(4)) && l.tool === id.slice(4)) ||
    (/^lay-m\d$/.test(id) && l.activeLayer === `MET${id.slice(5)}`) ||
    (id === "lay-ratsnest" && l.showRatsnest);
  const hasLayout = !!l.layouts[cellId];
  let disabled: boolean = !LAYOUT_NO_LAYOUT_OK.has(id) && !hasLayout;
  if (!disabled) {
    if (id === "lay-rotate" || id === "lay-flip") disabled = !l.selectedInstance && !l.selectedRef;
    else if (id.startsWith("lay-align-") || id.startsWith("lay-distribute-")) disabled = l.selected.length === 0 && !l.selectedInstance && !l.selectedRef;
    else if (id === "lay-array" || id === "lay-delete") disabled = l.selected.length === 0 && !l.selectedRef;
    else if (id === "lay-undo") disabled = (l.past[cellId]?.length ?? 0) === 0;
    else if (id === "lay-redo") disabled = (l.future[cellId]?.length ?? 0) === 0;
    else if (id === "lay-clear-rulers") disabled = l.rulers.length === 0;
    else if (id === "lay-descend") disabled = !l.selectedRef;
    else if (id === "lay-return") disabled = !descended && !l.foundryPeek;
    else if (id === "lay-update-placed") disabled = !l.layouts[cellId]?.refs?.length;
  }
  return (active ? 1 : 0) | (disabled ? 2 : 0);
}

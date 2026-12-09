// "Show in layout" / "Show in schematic" from any context menu: the split view (schematic beside
// layout, cross-probing live) with the device or net highlighted in both.

import { toggleSplitLayout } from "../model/crossprobe.ts";
import { layoutActions } from "../model/layout-store.ts";
import { actions, currentCell, useApp } from "../store.ts";

/** Opens the split view and highlights the net or device there. */
export function showInLayout(target: { net?: string | null; device?: string | null }) {
  const cell = currentCell(useApp.getState());
  if (!cell?.layout) {
    actions.toast(`${cell?.name ?? "This cell"} has no layout yet. Generate one in the Layout workspace (Ctrl+2), then try again.`);
    return;
  }
  toggleSplitLayout(true);
  if (useApp.getState().workspace !== "schematic") actions.setWorkspace("schematic");
  layoutActions.probe(target.net ?? null, target.device ?? null);
}

/** From the layout: the split view with the device or net picked in the schematic too. */
export function showInSchematic(target: { net?: string | null; device?: string | null }) {
  toggleSplitLayout(true);
  if (useApp.getState().workspace !== "schematic") actions.setWorkspace("schematic");
  layoutActions.probe(target.net ?? null, target.device ?? null);
}

/** Copies text, with a toast either way. */
export async function copyText(text: string, what = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    actions.toast(`${what} to the clipboard.`);
  } catch {
    actions.toast("The clipboard is not available here. Select the text and press Ctrl+C instead.");
  }
}

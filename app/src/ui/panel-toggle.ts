// Which panel each workspace has on each side, whether it is open, and toggling it: the logic
// behind the panel toggles (PanelToggles.tsx) and Ctrl+B, Ctrl+J and Ctrl+Shift+B (shortcuts.ts).
//
//   schematic  left: Browser   bottom: Results       right: Properties
//   layout     left: Layers    bottom: Tcl console   right: Inspect, Verify, PEX, Export
//   digital    left: Files     bottom: Results       right: Layout

import { layoutActions, useLayout } from "../model/layout-store.ts";
import { useApp } from "../store.ts";
import type { WorkspaceId } from "../store/state.ts";
import { useDigitalFlow } from "./digital-bridge.ts";
import { panelActions, usePanels } from "./panels.ts";

export type PanelSide = "left" | "bottom" | "right";

export const NAMES: Partial<Record<WorkspaceId, Partial<Record<PanelSide, string>>>> = {
  schematic: { left: "Browser", bottom: "Results", right: "Properties" },
  layout: { left: "Layers", bottom: "Tcl console", right: "Inspect, Verify, PEX, Export" },
  digital: { left: "Files", bottom: "Results", right: "Layout" },
};

/** The panel on that side of a workspace, or null when the workspace has none. */
export function panelName(ws: WorkspaceId, side: PanelSide): string | null {
  return NAMES[ws]?.[side] ?? null;
}

export function isOpen(ws: WorkspaceId, side: PanelSide): boolean {
  if (ws === "schematic") return side === "left" ? useApp.getState().browserOpen : side === "bottom" ? useApp.getState().bottomOpen : usePanels.getState().props;
  if (ws === "layout") {
    const l = useLayout.getState();
    return side === "left" ? l.leftOpen : side === "bottom" ? l.consoleOpen : l.drawerOpen;
  }
  if (ws === "digital") {
    const d = useDigitalFlow.getState();
    return side === "left" ? d.leftOpen : side === "bottom" ? d.bottomOpen : d.rightOpen;
  }
  return false;
}

/** Why the panel cannot show right now (the toggle is disabled with this title), or null. */
export function unavailable(ws: WorkspaceId, side: PanelSide): string | null {
  if (ws === "digital") return null;
  if (ws !== "layout") return null;
  const l = useLayout.getState();
  if (side === "right" && !l.layouts[useApp.getState().cellId]) return "Generate a layout to use this panel";
  if (side === "bottom" && l.foundryPeek) return "Return from the foundry cell to use the console";
  return null;
}

/** Shows or hides the panel on one side of the open workspace. */
export function togglePanel(side: PanelSide) {
  const ws = useApp.getState().workspace;
  if (!panelName(ws, side) || unavailable(ws, side)) return;
  const open = !isOpen(ws, side);
  if (ws === "schematic") {
    if (side === "left") useApp.setState({ browserOpen: open });
    else if (side === "bottom") useApp.setState({ bottomOpen: open });
    else panelActions.showProps(open);
  } else if (ws === "layout") {
    if (side === "left") layoutActions.setLeftOpen(open);
    else if (side === "bottom") layoutActions.setConsoleOpen(open);
    else if (open !== useLayout.getState().drawerOpen) layoutActions.toggleDrawer();
  } else if (ws === "digital") {
    const d = useDigitalFlow.getState();
    if (side === "left") d.setLeftOpen?.(open);
    else if (side === "bottom") d.setBottomOpen?.(open);
    else d.setRightOpen?.(open);
  }
}

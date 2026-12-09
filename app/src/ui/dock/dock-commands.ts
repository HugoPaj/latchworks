// Dock commands shared by the ribbon, the panel toggles and the command palette.

import { actions, useApp } from "../../store.ts";
import { isDockWorkspace } from "./dock-panels.ts";
import { dockActions } from "./dock-store.ts";

/** View → Reset layout: the open workspace's panels as they started, popped-out ones docked again. */
export function resetDockLayout() {
  const ws = useApp.getState().workspace;
  if (!isDockWorkspace(ws)) return;
  dockActions.reset(ws);
  actions.toast("Layout reset: every panel is back in its place. Drag a tab to move a panel, or out of the window to pop it out.");
}

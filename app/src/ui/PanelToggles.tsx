// Show and hide the open workspace's panels from one place: three icons beside the ribbon's
// command search (left, bottom, right, as in the window), and Ctrl+B, Ctrl+J and Ctrl+Shift+B.
// Each icon is the window with its panel filled while the panel is shown, outlined when hidden.
//
//   schematic  left: Browser   bottom: Results       right: Properties
//   layout     left: Layers    bottom: Tcl console   right: Inspect, Verify, PEX, Export
//   digital    none (the toggles are not shown)

import { layoutActions, useLayout } from "../model/layout-store.ts";
import { useApp } from "../store.ts";
import type { WorkspaceId } from "../store/state.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { panelActions, usePanels } from "./panels.ts";

export type PanelSide = "left" | "bottom" | "right";

const NAMES: Partial<Record<WorkspaceId, Record<PanelSide, string>>> = {
  schematic: { left: "Browser", bottom: "Results", right: "Properties" },
  layout: { left: "Layers", bottom: "Tcl console", right: "Inspect, Verify, PEX, Export" },
};

/** The panel on that side of a workspace, or null when the workspace has none. */
export function panelName(ws: WorkspaceId, side: PanelSide): string | null {
  return NAMES[ws]?.[side] ?? null;
}

function isOpen(ws: WorkspaceId, side: PanelSide): boolean {
  if (ws === "schematic") return side === "left" ? useApp.getState().browserOpen : side === "bottom" ? useApp.getState().bottomOpen : usePanels.getState().props;
  if (ws === "layout") {
    const l = useLayout.getState();
    return side === "left" ? l.leftOpen : side === "bottom" ? l.consoleOpen : l.drawerOpen;
  }
  return false;
}

/** Why the panel cannot show right now (the toggle is disabled with this title), or null. */
function unavailable(ws: WorkspaceId, side: PanelSide): string | null {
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
  } else {
    if (side === "left") layoutActions.setLeftOpen(open);
    else if (side === "bottom") layoutActions.setConsoleOpen(open);
    else if (open !== useLayout.getState().drawerOpen) layoutActions.toggleDrawer();
  }
}

const SIDES: [PanelSide, IconName, IconName, string][] = [
  ["left", "panelLeftOn", "panelLeft", "Ctrl+B"],
  ["bottom", "panelBottomOn", "panelBottom", "Ctrl+J"],
  ["right", "panelRightOn", "panelRight", "Ctrl+Shift+B"],
];

export function PanelToggles() {
  const ws = useApp((s) => s.workspace);
  const cellId = useApp((s) => s.cellId);
  // Subscribe to every flag the buttons show.
  useApp((s) => `${s.browserOpen}${s.bottomOpen}`);
  usePanels((s) => s.props);
  useLayout((s) => `${s.leftOpen}${s.consoleOpen}${s.drawerOpen}${!!s.foundryPeek}${!!s.layouts[cellId]}`);
  if (!NAMES[ws]) return null;
  return (
    <span className="rb-panels" role="group" aria-label="Panels">
      {SIDES.map(([side, onIcon, offIcon, keys]) => {
        const name = panelName(ws, side)!;
        const why = unavailable(ws, side);
        const on = !why && isOpen(ws, side);
        return (
          <button
            key={side}
            className="icon small"
            data-panel-toggle={side}
            aria-label={name}
            aria-pressed={on}
            disabled={!!why}
            title={why ?? `${name} (${keys})`}
            onClick={() => togglePanel(side)}
          >
            <Icon name={on ? onIcon : offIcon} size={16} />
          </button>
        );
      })}
    </span>
  );
}

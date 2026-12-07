// Show and hide the open workspace's panels from one place: three icons beside the ribbon's
// command search (left, bottom, right, as in the window), and Ctrl+B, Ctrl+J and Ctrl+Shift+B.
// Each icon is the window with its panel filled while the panel is shown, outlined when hidden.
//
//   schematic  left: Browser   bottom: Results       right: Properties
//   layout     left: Layers    bottom: Tcl console   right: Inspect, Verify, PEX, Export
//   digital    left: Verilog RTL                     right: Results

import { layoutActions, useLayout } from "../model/layout-store.ts";
import { useApp } from "../store.ts";
import type { WorkspaceId } from "../store/state.ts";
import { useDigitalFlow } from "./digital-bridge.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { panelActions, usePanels } from "./panels.ts";
import { Tooltip } from "./Tooltip.tsx";

export type PanelSide = "left" | "bottom" | "right";

const NAMES: Partial<Record<WorkspaceId, Partial<Record<PanelSide, string>>>> = {
  schematic: { left: "Browser", bottom: "Results", right: "Properties" },
  layout: { left: "Layers", bottom: "Tcl console", right: "Inspect, Verify, PEX, Export" },
  digital: { left: "Verilog RTL", right: "Results" },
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
  if (ws === "digital") {
    const d = useDigitalFlow.getState();
    return side === "left" ? d.leftOpen : side === "right" ? d.rightOpen : false;
  }
  return false;
}

/** Why the panel cannot show right now (the toggle is disabled with this title), or null. */
function unavailable(ws: WorkspaceId, side: PanelSide): string | null {
  if (ws === "digital") {
    const d = useDigitalFlow.getState();
    if (side === "right" && !d.hasResult) return "Run the digital flow to view results";
    return null;
  }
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
    else if (side === "right") d.setRightOpen?.(open);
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
  useDigitalFlow((d) => `${d.leftOpen}${d.rightOpen}${d.hasResult}`);
  if (!NAMES[ws]) return null;
  return (
    <span className="rb-panels" role="group" aria-label="Panels">
      {SIDES.map(([side, onIcon, offIcon, keys]) => {
        const name = panelName(ws, side);
        if (!name) return null;
        const why = unavailable(ws, side);
        const on = !why && isOpen(ws, side);
        return (
          <Tooltip
            key={side}
            title={`${on ? "Hide" : "Show"} ${name}`}
            keys={keys}
            hint={side === "left" ? "Toggle the left sidebar" : side === "bottom" ? "Toggle the bottom dock" : "Toggle the right inspector drawer"}
            note={why ?? undefined}
          >
            <button
              className="icon small"
              data-panel-toggle={side}
              aria-label={name}
              aria-pressed={on}
              disabled={!!why}
              onClick={() => togglePanel(side)}
            >
              <Icon name={on ? onIcon : offIcon} size={16} />
            </button>
          </Tooltip>
        );
      })}
    </span>
  );
}

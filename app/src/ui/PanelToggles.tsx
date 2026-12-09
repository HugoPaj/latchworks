// Show and hide the open workspace's panels from one place: three icons beside the ribbon's
// command search (left, bottom, right, as in the window), and Ctrl+B, Ctrl+J and Ctrl+Shift+B.
// Each icon is the window with its panel filled while the panel is shown, outlined when hidden.
// Which panel each workspace has where, and toggling it, is ui/panel-toggle.ts.

import { useLayout } from "../model/layout-store.ts";
import { useApp } from "../store.ts";
import { useDigitalFlow } from "./digital-bridge.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { isOpen, NAMES, panelName, togglePanel, unavailable, type PanelSide } from "./panel-toggle.ts";
import { usePanels } from "./panels.ts";
import { Tooltip } from "./Tooltip.tsx";
import { resetDockLayout } from "./dock/dock-commands.ts";

export { panelName, togglePanel, type PanelSide };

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
  useDigitalFlow((d) => `${d.leftOpen}${d.bottomOpen}${d.rightOpen}`);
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
      <Tooltip title="Reset layout" hint="Put this workspace's panels back where they started and dock every popped-out panel. Drag a panel's tab to move it, or out of the window to pop it out.">
        <button className="icon small" data-panel-reset="" aria-label="Reset layout" onClick={resetDockLayout}>
          <Icon name="restore" size={15} />
        </button>
      </Tooltip>
    </span>
  );
}

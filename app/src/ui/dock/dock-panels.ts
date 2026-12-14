// The panels each workspace docks, their names and smallest sizes, and the layout a workspace
// starts with (and goes back to with View → Reset layout). Pure data: no React, no stores.

import { leaf, makeTree, split, type DockPanelId, type DockTree } from "./dock-model.ts";

export type DockWorkspace = "schematic" | "layout" | "digital";

export interface DockPanelInfo {
  id: DockPanelId;
  title: string;
  /** An icon name of ui/Icon.tsx. */
  icon: string;
  /** Smallest width and height in px the panel is given. */
  minWidth: number;
  minHeight: number;
  /** The canvas a workspace is built around: shown frameless when alone and never hidden by toggles. */
  fixed?: boolean;
  /** Set on a `fixed` panel that can still be popped out into a window of its own. */
  popout?: boolean;
}

const p = (id: string, title: string, icon: string, minWidth = 160, minHeight = 96, fixed = false, popout = false): DockPanelInfo => ({ id, title, icon, minWidth, minHeight, fixed, ...(popout ? { popout } : {}) });

export const DOCK_PANELS: Record<DockWorkspace, DockPanelInfo[]> = {
  schematic: [
    p("browser", "Browser", "sheet", 170, 120),
    p("schematic", "Schematic", "wire", 240, 160, true, true),
    p("waves", "Waveforms", "waves", 260, 110),
    p("checks", "Checks", "checks", 200, 96),
    p("op", "Operating point", "opPoint", 200, 96),
    p("specs", "Specs", "check", 200, 96),
    p("properties", "Properties", "setup", 220, 140),
    p("tune", "Tune", "tune", 220, 140),
  ],
  layout: [
    p("layout-layers", "Layers", "layers", 160, 140),
    p("layout-canvas", "Layout", "generate", 280, 200, true, true),
    p("layout-console", "Tcl console", "netlist", 220, 80),
    p("layout-side", "Inspect · Verify · PEX", "checks", 260, 160),
  ],
  digital: [
    p("digital-files", "Sources", "verilog", 196, 140),
    p("digital-editor", "RTL editor", "netlist", 260, 160, true, true),
    p("digital-dock", "Results", "checks", 240, 110),
    p("digital-layout", "Silicon", "layers", 280, 160),
  ],
};

/** The Results panels of the schematic workspace: Ctrl+J and `bottomOpen` show and hide them together. */
export const RESULT_PANELS = ["waves", "checks", "op", "specs"] as const;
export type ResultPanel = (typeof RESULT_PANELS)[number];
export const isResultPanel = (id: string): id is ResultPanel => (RESULT_PANELS as readonly string[]).includes(id);

export function panelInfo(ws: DockWorkspace, id: DockPanelId): DockPanelInfo | undefined {
  return DOCK_PANELS[ws].find((x) => x.id === id);
}

export const panelIds = (ws: DockWorkspace): DockPanelId[] => DOCK_PANELS[ws].map((x) => x.id);

/** The layout each workspace starts with. Node ids are fixed so a saved layout's splitter resets to these shares. */
export function defaultDock(ws: DockWorkspace): DockTree {
  switch (ws) {
    case "schematic":
      return makeTree(
        split("root", "horizontal", [leaf("left", ["browser"]), split("center", "vertical", [leaf("sheet", ["schematic"]), leaf("results", ["checks", "waves", "op", "specs"])], [0.66, 0.34]), leaf("right", ["properties", "tune"])], [0.16, 0.64, 0.2]),
      );
    case "layout":
      return makeTree(split("root", "horizontal", [leaf("left", ["layout-layers"]), split("center", "vertical", [leaf("stage", ["layout-canvas"]), leaf("console", ["layout-console"])], [0.78, 0.22]), leaf("right", ["layout-side"])], [0.15, 0.6, 0.25]));
    case "digital":
      return makeTree(split("root", "horizontal", [leaf("left", ["digital-files"]), split("center", "vertical", [leaf("code", ["digital-editor"]), leaf("dock", ["digital-dock"])], [0.68, 0.32]), leaf("right", ["digital-layout"])], [0.17, 0.5, 0.33]));
  }
}

export const DOCK_WORKSPACES: DockWorkspace[] = ["schematic", "layout", "digital"];
export const isDockWorkspace = (ws: string): ws is DockWorkspace => (DOCK_WORKSPACES as string[]).includes(ws);
export const dockStorageKey = (ws: DockWorkspace) => `latchworks.dock.v1.${ws}`;

// Each workspace's dock layout (kept on this computer, `latchworks.dock.v1.<workspace>`), the
// panels popped out into windows of their own, and the drag in progress. The tree operations are
// dock-model.ts; this file applies them and saves the result.

import { create } from "zustand";
import {
  deserializeDock,
  dockAtRootEdge,
  movePanel,
  reorderTab,
  resetSplitSizes,
  resizeChildren,
  serializeDock,
  setActiveTab,
  type DockEdge,
  type DockPanelId,
  type DockTree,
  type DockZone,
} from "./dock-model.ts";
import { closePopoutWindow } from "../popout-window.ts";
import { defaultDock, dockStorageKey, DOCK_WORKSPACES, panelIds, type DockWorkspace } from "./dock-panels.ts";

/** Where a dragged panel would land if dropped now. */
export type DockDropTarget =
  | { kind: "leaf"; leafId: string; zone: DockZone; rect: DockRect; zoneRect: DockRect }
  | { kind: "root"; edge: DockEdge; rect: DockRect; zoneRect: DockRect }
  | { kind: "popout" }
  | null;

export interface DockRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface DockDrag {
  ws: DockWorkspace;
  panelId: DockPanelId;
  title: string;
  x: number;
  y: number;
  target: DockDropTarget;
}

export interface DockState {
  trees: Record<DockWorkspace, DockTree>;
  /** Panel shown full-screen in each workspace, if any. */
  max: Record<DockWorkspace, DockPanelId | null>;
  /** Panels shown in a window of their own, by `<workspace>:<panel>`. */
  popped: Record<string, Window>;
  drag: DockDrag | null;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadDock(ws: DockWorkspace, store: Pick<Storage, "getItem"> | null = storage()): DockTree {
  let text: string | null = null;
  try {
    text = store?.getItem(dockStorageKey(ws)) ?? null;
  } catch {
    text = null;
  }
  return deserializeDock(text, panelIds(ws), defaultDock(ws));
}

function saveDock(ws: DockWorkspace, tree: DockTree) {
  try {
    storage()?.setItem(dockStorageKey(ws), serializeDock(tree));
  } catch {
    /* private window: the layout lasts while the window is open */
  }
}

export const popKey = (ws: DockWorkspace, id: DockPanelId) => `${ws}:${id}`;

export const useDock = create<DockState>(() => ({
  trees: Object.fromEntries(DOCK_WORKSPACES.map((ws) => [ws, loadDock(ws)])) as Record<DockWorkspace, DockTree>,
  max: Object.fromEntries(DOCK_WORKSPACES.map((ws) => [ws, null])) as Record<DockWorkspace, DockPanelId | null>,
  popped: {},
  drag: null,
}));

function update(ws: DockWorkspace, fn: (t: DockTree) => DockTree) {
  const cur = useDock.getState().trees[ws];
  const next = fn(cur);
  if (next === cur) return;
  useDock.setState((s) => ({ trees: { ...s.trees, [ws]: next } }));
  saveDock(ws, next);
}

export const dockActions = {
  tree: (ws: DockWorkspace) => useDock.getState().trees[ws],
  move(ws: DockWorkspace, panelId: DockPanelId, leafId: string, zone: DockZone, index?: number) {
    update(ws, (t) => movePanel(t, panelId, leafId, zone, index));
  },
  dockAtEdge(ws: DockWorkspace, panelId: DockPanelId, edge: DockEdge) {
    update(ws, (t) => dockAtRootEdge(t, panelId, edge));
  },
  reorder(ws: DockWorkspace, leafId: string, from: number, to: number) {
    update(ws, (t) => reorderTab(t, leafId, from, to));
  },
  activate(ws: DockWorkspace, panelId: DockPanelId) {
    update(ws, (t) => setActiveTab(t, panelId));
  },
  /** Sets the shares of the drawn children (`indices` into the tree split's children). */
  resize(ws: DockWorkspace, splitId: string, indices: readonly number[], sizes: readonly number[]) {
    update(ws, (t) => resizeChildren(t, splitId, indices, sizes));
  },
  resetSplit(ws: DockWorkspace, splitId: string) {
    update(ws, (t) => resetSplitSizes(t, splitId, defaultDock(ws)));
  },
  /** The workspace's layout as it started, with every popped-out panel docked again. */
  reset(ws: DockWorkspace) {
    const s = useDock.getState();
    const popped = { ...s.popped };
    for (const key of Object.keys(popped)) {
      if (key.startsWith(`${ws}:`)) {
        closePopoutWindow(popped[key]);
        delete popped[key];
      }
    }
    const tree = defaultDock(ws);
    useDock.setState({ trees: { ...s.trees, [ws]: tree }, max: { ...s.max, [ws]: null }, popped, drag: null });
    try {
      storage()?.removeItem(dockStorageKey(ws));
    } catch {}
  },
  toggleMax(ws: DockWorkspace, id: DockPanelId) {
    useDock.setState((s) => ({ max: { ...s.max, [ws]: s.max[ws] === id ? null : id } }));
  },
  clearMax(ws: DockWorkspace) {
    if (useDock.getState().max[ws] !== null) useDock.setState((s) => ({ max: { ...s.max, [ws]: null } }));
  },
  isPopped: (ws: DockWorkspace, id: DockPanelId) => !!useDock.getState().popped[popKey(ws, id)],
  /** Records a panel's window (opened by the caller inside the user's gesture). */
  setPopped(ws: DockWorkspace, id: DockPanelId, win: Window) {
    useDock.setState((s) => ({
      popped: { ...s.popped, [popKey(ws, id)]: win },
      ...(s.max[ws] === id ? { max: { ...s.max, [ws]: null } } : {}),
    }));
  },
  /** Docks a popped-out panel back where it was; `close` also closes its window. */
  dock(ws: DockWorkspace, id: DockPanelId, close = true) {
    const key = popKey(ws, id);
    const win = useDock.getState().popped[key];
    if (!win) return;
    if (close) closePopoutWindow(win);
    useDock.setState((s) => {
      const popped = { ...s.popped };
      delete popped[key];
      return { popped };
    });
  },
  /** Docks every panel of a workspace (its screen is going away). */
  dockAll(ws: DockWorkspace) {
    for (const key of Object.keys(useDock.getState().popped)) if (key.startsWith(`${ws}:`)) dockActions.dock(ws, key.slice(ws.length + 1));
  },
  setDrag(drag: DockDrag | null) {
    useDock.setState({ drag });
  },
};

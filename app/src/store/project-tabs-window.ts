// This window's project tabs: the controller of project-tabs.ts over the real stores
// (project-session.ts), kept in step with the shown project.

import { backend, openProjectWindow } from "../bridge.ts";
import { resultIds } from "../model/results.ts";
import { actions } from "../store.ts";
import { createProjectTabs, type ProjectTabMeta } from "./project-tabs.ts";
import {
  beforeSessionSwitch,
  blankSession,
  captureSession,
  flushSession,
  metaOfSession,
  restoreSession,
  saveSessionSnapshot,
  sessionMeta,
  sessionResultIds,
  type ProjectSession,
} from "./project-session.ts";
import { get, useApp } from "./state.ts";

async function confirmClose(_meta: ProjectTabMeta, reason: string): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if ("__TAURI_INTERNALS__" in window) {
    try {
      const { ask } = await import("@tauri-apps/plugin-dialog");
      return await ask(reason, { title: "Close this project tab?", kind: "warning", okLabel: "Close anyway", cancelLabel: "Keep open" });
    } catch {
      /* fall back to the browser's own question */
    }
  }
  return typeof window.confirm === "function" ? window.confirm(`${reason}\n\nClose the tab anyway?`) : false;
}

export const projectTabs = createProjectTabs<ProjectSession>({
  current: sessionMeta,
  flush: flushSession,
  beforeSwitch: beforeSessionSwitch,
  capture: captureSession,
  restore: restoreSession,
  blank: () => blankSession(projectTabs.store.getState().tabs.length === 0),
  metaOf: metaOfSession,
  saveSnapshot: saveSessionSnapshot,
  discard(snap) {
    // Its results go, unless the shown project or another tab still shows them.
    const kept = new Set([...resultIds(get().sim.plots), ...tabResultIds()]);
    const gone = sessionResultIds(snap).filter((id) => !kept.has(id));
    if (gone.length) void backend().then((api) => api.release(gone)).catch(() => {});
  },
  async openWindow(opts) {
    try {
      return await openProjectWindow(opts);
    } catch {
      return false;
    }
  },
  confirmClose,
  toast: (message) => actions.toast(message),
});

/** The large results the stashed tabs' plots refer to: the backend keeps them while the tabs are open. */
export function tabResultIds(): Set<number> {
  const out = new Set<number>();
  for (const snap of projectTabs.snapshots() as ProjectSession[]) for (const id of sessionResultIds(snap)) out.add(id);
  return out;
}

// A project opened, closed, renamed or saved outside the controller: the tabs follow.
useApp.subscribe((s, prev) => {
  if (s.project === prev.project && s.dir === prev.dir && s.saveState === prev.saveState) return;
  if (projectTabs.busy()) return;
  if (!s.project) {
    if (prev.project) projectTabs.forgetActive();
    return;
  }
  if (!projectTabs.store.getState().activeTabId) projectTabs.adopt();
  else projectTabs.sync();
});

/**
 * Hands a tab's project to another Latchworks window (Move to window…): its edits are written,
 * the other window opens it, and the tab closes here once it has.
 */
export async function moveTabToWindow(tabId: string, windowId: string): Promise<boolean> {
  const { askWindowToAdopt } = await import("../window-bus.ts");
  const tab = projectTabs.store.getState().tabs.find((t) => t.id === tabId);
  if (!tab) return false;
  if (!tab.dir) {
    actions.toast(`${tab.name} came from a live session and has no folder on this computer, so it cannot move to another window. Use Save a copy first.`);
    return false;
  }
  if (projectTabs.store.getState().activeTabId === tabId && !(await flushSession())) return false;
  const reply = await askWindowToAdopt(windowId, tab.dir, tab.name);
  if (!reply.ok) {
    actions.toast(`Could not move ${tab.name} to the other window: ${reply.error ?? "it did not open it"}. It stays here.`);
    return false;
  }
  return projectTabs.release(tabId);
}

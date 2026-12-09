// Application state. Every document change goes through `edit`, which records undo history,
// marks results stale and schedules autosave.
//
// This is the store's entry: it composes the actions of store/*-actions.ts into `actions`,
// re-exports the state (store/state.ts), derived data (store/derived.ts) and persistence and
// live-session hooks (store/persistence.ts), and registers the store's subscriptions once.
// Import from here; the action modules import `actions` back from this file (only when called).

import { backend } from "./bridge.ts";
import { resultIds } from "./model/results.ts";
import { useApp, writePref } from "./store/state.ts";
import { projectActions } from "./store/project-actions.ts";
import { editActions } from "./store/edit-actions.ts";
import { simActions } from "./store/sim-actions.ts";
import { tabResultIds } from "./store/project-tabs-window.ts";

export { useApp, readPref, writePref, type BackstagePage, type HierarchyFrame, type Modal, type RibbonTab, type SimState, type Tool, type WorkspaceId } from "./store/state.ts";
export { currentCell, derived, pdkOf, simData, simResults } from "./store/derived.ts";
export { adoptShared, forgetRecent, onProjectTabSwitch, recents, savedProject, saveProjectNow, setOutsideChangeHandler, setSharedHooks, type Recent, type SharedHooks } from "./store/persistence.ts";
export { projectTabs, tabResultIds } from "./store/project-tabs-window.ts";
export type { ProjectTabMeta } from "./store/project-tabs.ts";

// ---------- actions ----------

export const actions = {
  ...projectActions,
  ...editActions,
  ...simActions,
};

// ---------- subscriptions ----------

/** Large results something besides the screen still refers to (earlier runs kept for overlay). */
let heldResults: () => Set<number> = () => new Set();
export function setResultHolder(fn: () => Set<number>) {
  heldResults = fn;
}

// Large results stay with the backend until nothing shows or keeps them any more.
useApp.subscribe((s, prev) => {
  if (s.sim.plots === prev.sim.plots) return;
  // The other project tabs keep theirs too, until they close.
  const kept = new Set([...resultIds(s.sim.plots), ...heldResults(), ...tabResultIds()]);
  const gone = resultIds(prev.sim.plots).filter((id) => !kept.has(id));
  if (gone.length) void backend().then((api) => api.release(gone)).catch(() => {});
});

// "Live: re-run after every change" is a preference: it stays as the user left it.
useApp.subscribe((s, prev) => {
  if (s.autoRun !== prev.autoRun) writePref("autoRun", s.autoRun ? "1" : "");
});

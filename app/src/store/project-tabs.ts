// Several projects open in one window, one tab each (ui/ProjectTabBar.tsx). The shown project
// lives in the stores as before; every other tab keeps a snapshot of its session
// (store/project-session.ts) and gets it back when clicked, with its edits, undo history,
// selection and results as they were left.
//
// The controller is built over an adapter (`createProjectTabs`), so the tab logic runs in the
// tests without the stores (app/test/project-tabs.test.ts); `projectTabs` is the window's own.

import { create, type StoreApi, type UseBoundStore } from "zustand";
import { samePath } from "../collab/paths.ts";
import type { SessionMeta } from "./project-session.ts";

export interface ProjectTabMeta extends SessionMeta {
  id: string;
}

export interface ProjectTabsState {
  tabs: ProjectTabMeta[];
  /** The tab whose project the window shows; null on the start screen. */
  activeTabId: string | null;
}

/** What the controller needs from the window: the shown session, and showing another. */
export interface TabAdapter<S> {
  /** The shown project's tab description, or null with none. */
  current(): SessionMeta | null;
  /** Writes the shown project's unsaved edits; false when the window moved on meanwhile. */
  flush(): Promise<boolean>;
  /** Called before the shown project is put aside (a live session ends). */
  beforeSwitch(): void;
  capture(): S;
  restore(snapshot: S): void;
  /** Shows no project (the start screen). */
  blank(): void;
  metaOf(snapshot: S): SessionMeta | null;
  /** Writes a stashed project whose last save failed; false when that failed again. */
  saveSnapshot(snapshot: S): Promise<boolean>;
  /** A closed tab's snapshot goes (its results are released). */
  discard(snapshot: S): void;
  /** Opens the project in a window of its own; false when that could not be done. */
  openWindow(opts: { dir: string; title: string; x?: number; y?: number }): Promise<boolean>;
  /** Asks before closing a tab that would lose something; true to close. */
  confirmClose(meta: ProjectTabMeta, reason: string): Promise<boolean>;
  toast(message: string): void;
}

// ---------- pure helpers ----------

/** The tabs with one moved from `from` to `to` (indices clamped; out of range changes nothing). */
export function moveTab<T>(tabs: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= tabs.length) return [...tabs];
  const dest = Math.max(0, Math.min(tabs.length - 1, to));
  const out = [...tabs];
  const [t] = out.splice(from, 1);
  out.splice(dest, 0, t);
  return out;
}

/** The tab shown after `id` closes: the one to its right, else to its left, else none. */
export function neighborAfterClose(tabs: readonly { id: string }[], id: string): string | null {
  const i = tabs.findIndex((t) => t.id === id);
  if (i < 0) return null;
  return tabs[i + 1]?.id ?? tabs[i - 1]?.id ?? null;
}

/** The tab of a project folder, if one is open. */
export function tabOfDir<T extends { dir: string | null }>(tabs: readonly T[], dir: string | null | undefined): T | undefined {
  return dir ? tabs.find((t) => t.dir && samePath(t.dir, dir)) : undefined;
}

/** Why closing a tab now would lose something (null when it can close). */
export function tabCloseReason(meta: SessionMeta, running: boolean): string | null {
  if (!meta.dir) return `${meta.name} came from a live session and has no folder on this computer. Use Save a copy first to keep it.`;
  if (meta.saveState === "error") return `The latest changes to ${meta.name} could not be written to ${meta.dir}. They are kept for crash recovery; keep the tab open to retry saving.`;
  if (running) return `A simulation of ${meta.name} is still running. Closing the tab stops it.`;
  return null;
}

// ---------- the controller ----------

export interface ProjectTabsController {
  store: UseBoundStore<StoreApi<ProjectTabsState>>;
  /** Whether the controller is changing the shown project (store subscriptions ignore that). */
  busy(): boolean;
  snapshotOf(id: string): unknown;
  snapshots(): unknown[];
  /** Records the shown project as a tab when it has none (a project opened outside the controller). */
  adopt(): ProjectTabMeta | null;
  /** Keeps the shown tab's name, folder and save state in step with the project. */
  sync(): void;
  /** Forgets the shown tab (its project was closed outside the controller). */
  forgetActive(): void;
  /** Shows the tab of `dir` when it is open but not shown; true when it did. */
  showIfOpen(dir: string): Promise<boolean>;
  /** Puts the shown project aside in its tab so that another one can be opened in a new tab. */
  stashForNew(): Promise<boolean>;
  activate(id: string): Promise<boolean>;
  cycle(delta: number): Promise<boolean>;
  /** Closes a tab; `confirm` asks first when that would lose something. */
  close(id: string, opts?: { confirm?: boolean; running?: boolean }): Promise<boolean>;
  closeActive(): Promise<boolean>;
  closeOthers(id: string): Promise<boolean>;
  reorder(from: number, to: number): void;
  /** Moves a tab's project into a window of its own (at the drop point when given). */
  detach(id: string, at?: { x: number; y: number }): Promise<boolean>;
  detachActive(at?: { x: number; y: number }): Promise<boolean>;
  /** Closes a tab whose project another window has taken (after saving it). */
  release(id: string): Promise<boolean>;
}

export function createProjectTabs<S>(adapter: TabAdapter<S>): ProjectTabsController {
  const store = create<ProjectTabsState>(() => ({ tabs: [], activeTabId: null }));
  const snaps = new Map<string, S>();
  let seq = 1;
  let depth = 0;
  const get = store.getState;
  const put = (patch: Partial<ProjectTabsState>) => store.setState(patch);
  const guarded = async <T>(fn: () => Promise<T>): Promise<T> => {
    depth++;
    try {
      return await fn();
    } finally {
      depth--;
    }
  };
  const newTab = (meta: SessionMeta): ProjectTabMeta => ({ id: `t${seq++}`, ...meta });

  /** Puts the shown project into its tab's snapshot. False when its unsaved edits could not be handled. */
  async function stashActive(): Promise<boolean> {
    const id = get().activeTabId;
    const cur = adapter.current();
    if (!id || !cur) return true;
    if (!(await adapter.flush())) return false;
    adapter.beforeSwitch();
    const snap = adapter.capture();
    snaps.set(id, snap);
    const meta = adapter.metaOf(snap) ?? cur;
    put({ tabs: get().tabs.map((t) => (t.id === id ? { ...t, ...meta } : t)), activeTabId: null });
    return true;
  }

  function show(id: string) {
    const snap = snaps.get(id);
    if (!snap) return false;
    snaps.delete(id);
    adapter.restore(snap);
    const meta = adapter.metaOf(snap);
    put({ activeTabId: id, tabs: get().tabs.map((t) => (t.id === id && meta ? { ...t, ...meta } : t)) });
    return true;
  }

  function drop(id: string) {
    const snap = snaps.get(id);
    if (snap) {
      snaps.delete(id);
      adapter.discard(snap);
    }
    put({ tabs: get().tabs.filter((t) => t.id !== id), activeTabId: get().activeTabId === id ? null : get().activeTabId });
  }

  const ctl: ProjectTabsController = {
    store,
    busy: () => depth > 0,
    snapshotOf: (id) => snaps.get(id),
    snapshots: () => [...snaps.values()],

    adopt() {
      if (get().activeTabId) return null;
      const cur = adapter.current();
      if (!cur) return null;
      const tab = newTab(cur);
      put({ tabs: [...get().tabs, tab], activeTabId: tab.id });
      return tab;
    },

    sync() {
      const id = get().activeTabId;
      const cur = adapter.current();
      if (!id || !cur) return;
      const tabs = get().tabs;
      const t = tabs.find((x) => x.id === id);
      if (!t || (t.dir === cur.dir && t.name === cur.name && t.pdk === cur.pdk && t.saveState === cur.saveState)) return;
      put({ tabs: tabs.map((x) => (x.id === id ? { ...x, ...cur } : x)) });
    },

    forgetActive() {
      const id = get().activeTabId;
      if (id) drop(id);
    },

    showIfOpen(dir) {
      const tab = tabOfDir(get().tabs, dir);
      if (!tab || tab.id === get().activeTabId) return Promise.resolve(false);
      return ctl.activate(tab.id);
    },

    stashForNew: () => guarded(stashActive),

    activate: (id) =>
      guarded(async () => {
        if (get().activeTabId === id) return true;
        if (!get().tabs.some((t) => t.id === id) || !snaps.has(id)) return false;
        if (!(await stashActive())) return false;
        return show(id);
      }),

    async cycle(delta) {
      const { tabs, activeTabId } = get();
      if (tabs.length < 2) return false;
      const i = Math.max(0, tabs.findIndex((t) => t.id === activeTabId));
      return ctl.activate(tabs[(i + delta + tabs.length * 4) % tabs.length].id);
    },

    close: (id, opts = {}) =>
      guarded(async () => {
        const tab = get().tabs.find((t) => t.id === id);
        if (!tab) return false;
        const active = get().activeTabId === id;
        if (active) {
          if (!(await adapter.flush())) return false;
          const now = { ...tab, ...(adapter.current() ?? {}) };
          const reason = opts.confirm ? tabCloseReason(now, !!opts.running) : null;
          if (reason && !(await adapter.confirmClose(now, reason))) return false;
          adapter.beforeSwitch();
          const next = neighborAfterClose(get().tabs, id);
          put({ tabs: get().tabs.filter((t) => t.id !== id), activeTabId: null });
          if (next && snaps.has(next)) show(next);
          else adapter.blank();
          return true;
        }
        const snap = snaps.get(id);
        if (snap) {
          const meta = adapter.metaOf(snap);
          if (meta && meta.dir && meta.saveState !== "saved" && !(await adapter.saveSnapshot(snap))) {
            const reason = tabCloseReason({ ...meta, saveState: "error" }, false)!;
            if (!opts.confirm || !(await adapter.confirmClose({ ...tab, ...meta }, reason))) return false;
          } else if (opts.confirm && meta && !meta.dir && !(await adapter.confirmClose({ ...tab, ...meta }, tabCloseReason(meta, false)!))) return false;
        }
        drop(id);
        return true;
      }),

    async closeActive() {
      const id = get().activeTabId;
      if (id) return ctl.close(id);
      // A project shown without a tab (set directly): close it all the same.
      if (adapter.current()) {
        if (!(await adapter.flush())) return false;
        adapter.blank();
      }
      return true;
    },

    async closeOthers(id) {
      if (!(await ctl.activate(id))) return false;
      let ok = true;
      for (const t of [...get().tabs]) if (t.id !== id) ok = (await ctl.close(t.id, { confirm: true })) && ok;
      return ok;
    },

    reorder(from, to) {
      const tabs = get().tabs;
      const next = moveTab(tabs, from, to);
      if (next.some((t, i) => t !== tabs[i])) put({ tabs: next });
    },

    detach: (id, at) =>
      guarded(async () => {
        const tab = get().tabs.find((t) => t.id === id);
        if (!tab) return false;
        if (get().tabs.length < 2) {
          adapter.toast(`${tab.name} is this window's only project, so it stays here. Open another project first, then drag a tab out to give it a window of its own.`);
          return false;
        }
        const active = get().activeTabId === id;
        if (active && !(await adapter.flush())) return false;
        const meta = active ? { ...tab, ...(adapter.current() ?? {}) } : { ...tab, ...(snaps.has(id) ? adapter.metaOf(snaps.get(id)!) : {}) };
        if (!meta.dir) {
          adapter.toast(`${meta.name} came from a live session and has no folder on this computer, so it cannot move to another window. Use Save a copy first.`);
          return false;
        }
        if (!active) {
          const snap = snaps.get(id);
          if (snap && meta.saveState !== "saved" && !(await adapter.saveSnapshot(snap))) {
            adapter.toast(`Could not save ${meta.name} before moving it, so it stays in this window. Check its folder (${meta.dir}) and try again.`);
            return false;
          }
        }
        if (!(await adapter.openWindow({ dir: meta.dir, title: meta.name, x: at?.x, y: at?.y }))) {
          adapter.toast(`Could not open a new window for ${meta.name}. Allow pop-ups for Latchworks and try again.`);
          return false;
        }
        if (active) {
          adapter.beforeSwitch();
          const next = neighborAfterClose(get().tabs, id);
          put({ tabs: get().tabs.filter((t) => t.id !== id), activeTabId: null });
          if (next && snaps.has(next)) show(next);
          else adapter.blank();
        } else drop(id);
        return true;
      }),

    detachActive(at) {
      const id = get().activeTabId;
      return id ? ctl.detach(id, at) : Promise.resolve(false);
    },

    release: (id) =>
      guarded(async () => {
        const tab = get().tabs.find((t) => t.id === id);
        if (!tab) return false;
        if (get().activeTabId === id) {
          if (!(await adapter.flush())) return false;
          adapter.beforeSwitch();
          const next = neighborAfterClose(get().tabs, id);
          put({ tabs: get().tabs.filter((t) => t.id !== id), activeTabId: null });
          if (next && snaps.has(next)) show(next);
          else adapter.blank();
          return true;
        }
        const snap = snaps.get(id);
        if (snap && adapter.metaOf(snap)?.saveState !== "saved" && !(await adapter.saveSnapshot(snap))) return false;
        drop(id);
        return true;
      }),
  };
  return ctl;
}

// Project tabs (src/store/project-tabs.ts): the controller over a stand-in window, and the pure
// helpers. Run with `node --test test/project-tabs.test.ts` in app/.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createProjectTabs, moveTab, neighborAfterClose, tabCloseReason, tabOfDir, type ProjectTabMeta, type TabAdapter } from "../src/store/project-tabs.ts";
import type { SessionMeta } from "../src/store/project-session.ts";
import { projectFromUrl, projectWindowUrl } from "../src/bridge.ts";
import { forMe, peersAfter, type BusMessage } from "../src/window-bus.ts";
import { guardWithOtherTabs } from "../src/desktop-lifecycle.ts";
import { insertionIndex, isTearOff, TEAR_OFF_PX } from "../src/ui/project-tab-drag.ts";

/** A session as the stand-in window holds it: the project's description and an edit counter. */
interface FakeSession {
  meta: SessionMeta;
  edits: number;
}

function fakeWindow(opts: { flushOk?: boolean; saveOk?: boolean; openOk?: boolean; confirm?: boolean } = {}) {
  const log: string[] = [];
  const w = {
    shown: null as FakeSession | null,
    log,
    toasts: [] as string[],
    windows: [] as { dir: string; title: string; x?: number; y?: number }[],
    discarded: [] as string[],
    confirms: [] as string[],
    open(dir: string | null, name = dir?.split("/").pop() ?? "shared") {
      w.shown = { meta: { dir, name, pdk: "sky130", saveState: "saved" }, edits: 0 };
    },
  };
  const adapter: TabAdapter<FakeSession> = {
    current: () => (w.shown ? { ...w.shown.meta } : null),
    flush: async () => {
      log.push("flush");
      if (opts.flushOk === false) return false;
      if (w.shown && w.shown.meta.saveState === "unsaved") w.shown.meta.saveState = "saved";
      return true;
    },
    beforeSwitch: () => log.push("beforeSwitch"),
    capture: () => {
      log.push(`capture ${w.shown?.meta.name}`);
      return structuredClone(w.shown!);
    },
    restore: (s) => {
      log.push(`restore ${s.meta.name}`);
      w.shown = structuredClone(s);
    },
    blank: () => {
      log.push("blank");
      w.shown = null;
    },
    metaOf: (s) => ({ ...s.meta }),
    saveSnapshot: async (s) => {
      log.push(`saveSnapshot ${s.meta.name}`);
      return opts.saveOk !== false;
    },
    discard: (s) => w.discarded.push(s.meta.name),
    openWindow: async (o) => {
      w.windows.push(o);
      return opts.openOk !== false;
    },
    confirmClose: async (_m: ProjectTabMeta, reason: string) => {
      w.confirms.push(reason);
      return !!opts.confirm;
    },
    toast: (m) => w.toasts.push(m),
  };
  const tabs = createProjectTabs(adapter);
  /** Opens a project in a new tab, as project-actions.ts does. */
  const openNew = async (dir: string | null, name?: string) => {
    if (dir && (await tabs.showIfOpen(dir))) return;
    assert.ok(await tabs.stashForNew());
    w.open(dir, name);
    tabs.adopt();
  };
  return { w, tabs, openNew, names: () => tabs.store.getState().tabs.map((t) => t.name), active: () => tabs.store.getState().tabs.find((t) => t.id === tabs.store.getState().activeTabId)?.name ?? null };
}

test("pure helpers: move, neighbour, folder lookup, close reasons", () => {
  assert.deepEqual(moveTab(["a", "b", "c", "d"], 0, 2), ["b", "c", "a", "d"]);
  assert.deepEqual(moveTab(["a", "b", "c"], 2, 0), ["c", "a", "b"]);
  assert.deepEqual(moveTab(["a", "b", "c"], 1, 99), ["a", "c", "b"]);
  assert.deepEqual(moveTab(["a", "b"], 5, 0), ["a", "b"]);
  const ts = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.equal(neighborAfterClose(ts, "b"), "c");
  assert.equal(neighborAfterClose(ts, "c"), "b");
  assert.equal(neighborAfterClose([{ id: "a" }], "a"), null);
  assert.equal(neighborAfterClose(ts, "zz"), null);
  const dirs = [{ dir: "/p/amp" }, { dir: null }, { dir: "/p/ldo" }];
  assert.equal(tabOfDir(dirs, "/p/ldo/"), dirs[2]);
  assert.equal(tabOfDir(dirs, "/p/none"), undefined);
  assert.equal(tabOfDir(dirs, null), undefined);
  const meta: SessionMeta = { dir: "/p/amp", name: "amp", pdk: "sky130", saveState: "saved" };
  assert.equal(tabCloseReason(meta, false), null);
  assert.match(tabCloseReason(meta, true)!, /simulation/);
  assert.match(tabCloseReason({ ...meta, saveState: "error" }, false)!, /could not be written/);
  assert.match(tabCloseReason({ ...meta, dir: null }, false)!, /Save a copy/);
});

test("opening projects adds tabs; opening an open folder shows its tab", async () => {
  const { w, tabs, openNew, names, active } = fakeWindow();
  await openNew("/p/amp");
  await openNew("/p/ldo");
  assert.deepEqual(names(), ["amp", "ldo"]);
  assert.equal(active(), "ldo");
  assert.equal(tabs.snapshots().length, 1);
  w.shown!.edits = 7;
  await openNew("/p/amp");
  assert.deepEqual(names(), ["amp", "ldo"]);
  assert.equal(active(), "amp");
  assert.equal(w.shown!.meta.name, "amp");
  // Back to ldo: its edits are as they were left.
  await tabs.cycle(1);
  assert.equal(active(), "ldo");
  assert.equal(w.shown!.edits, 7);
  assert.equal(tabs.busy(), false);
});

test("switching flushes the shown project and ends its live session first", async () => {
  const { w, tabs, openNew } = fakeWindow();
  await openNew("/p/amp");
  await openNew("/p/ldo");
  w.shown!.meta.saveState = "unsaved";
  w.log.length = 0;
  const amp = tabs.store.getState().tabs[0].id;
  assert.ok(await tabs.activate(amp));
  assert.deepEqual(w.log, ["flush", "beforeSwitch", "capture ldo", "restore amp"]);
  // The stashed tab shows the state after the flush.
  assert.equal(tabs.store.getState().tabs[1].saveState, "saved");
});

test("a failed flush keeps the shown project", async () => {
  const { w, tabs, openNew, active } = fakeWindow();
  await openNew("/p/amp");
  await openNew("/p/ldo");
  const t = fakeWindow({ flushOk: false });
  await t.openNew("/p/a");
  assert.equal(await t.tabs.stashForNew(), false);
  assert.equal(t.active(), "a");
  assert.equal(t.w.shown!.meta.name, "a");
  assert.equal(active(), "ldo");
  assert.ok(w.shown);
  assert.equal(tabs.busy(), false);
});

test("closing the shown tab shows its neighbour, the last one the start screen", async () => {
  const { w, tabs, openNew, names, active } = fakeWindow();
  await openNew("/p/a");
  await openNew("/p/b");
  await openNew("/p/c");
  await tabs.activate(tabs.store.getState().tabs[1].id);
  assert.ok(await tabs.closeActive());
  assert.deepEqual(names(), ["a", "c"]);
  assert.equal(active(), "c");
  assert.ok(await tabs.closeActive());
  assert.equal(active(), "a");
  assert.ok(await tabs.closeActive());
  assert.deepEqual(names(), []);
  assert.equal(w.shown, null);
  assert.equal(w.log.at(-1), "blank");
});

test("closing a background tab drops its snapshot; a failed save asks first", async () => {
  const keep = fakeWindow({ saveOk: false, confirm: false });
  await keep.openNew("/p/a");
  keep.w.shown!.meta.saveState = "error";
  // Stashing with a failing flush is stubbed out here: the error stays on the snapshot.
  await keep.openNew("/p/b");
  const snapA = keep.tabs.snapshotOf(keep.tabs.store.getState().tabs[0].id) as FakeSession;
  snapA.meta.saveState = "error";
  assert.equal(await keep.tabs.close(keep.tabs.store.getState().tabs[0].id, { confirm: true }), false);
  assert.deepEqual(keep.names(), ["a", "b"]);
  assert.equal(keep.w.confirms.length, 1);

  const drop = fakeWindow({ saveOk: false, confirm: true });
  await drop.openNew("/p/a");
  await drop.openNew("/p/b");
  (drop.tabs.snapshotOf(drop.tabs.store.getState().tabs[0].id) as FakeSession).meta.saveState = "unsaved";
  assert.ok(await drop.tabs.close(drop.tabs.store.getState().tabs[0].id, { confirm: true }));
  assert.deepEqual(drop.names(), ["b"]);
  assert.deepEqual(drop.w.discarded, ["a"]);
  assert.equal(drop.active(), "b");
});

test("a running simulation or a live-session project asks before its tab closes", async () => {
  const no = fakeWindow({ confirm: false });
  await no.openNew("/p/a");
  assert.equal(await no.tabs.close(no.tabs.store.getState().activeTabId!, { confirm: true, running: true }), false);
  assert.deepEqual(no.names(), ["a"]);
  assert.match(no.w.confirms[0], /simulation/);
  await no.openNew(null, "shared");
  assert.equal(await no.tabs.close(no.tabs.store.getState().activeTabId!, { confirm: true }), false);
  assert.match(no.w.confirms[1], /live session/);
  // Without `confirm` (the app closing it on purpose) nothing asks.
  assert.ok(await no.tabs.close(no.tabs.store.getState().activeTabId!));
  assert.deepEqual(no.names(), ["a"]);
});

test("closing other tabs keeps the chosen one shown", async () => {
  const { tabs, openNew, names, active } = fakeWindow();
  for (const d of ["a", "b", "c", "d"]) await openNew(`/p/${d}`);
  assert.ok(await tabs.closeOthers(tabs.store.getState().tabs[1].id));
  assert.deepEqual(names(), ["b"]);
  assert.equal(active(), "b");
  assert.equal(tabs.snapshots().length, 0);
});

test("reordering moves tabs without changing what is shown", async () => {
  const { tabs, openNew, names, active } = fakeWindow();
  for (const d of ["a", "b", "c"]) await openNew(`/p/${d}`);
  const before = tabs.store.getState().tabs;
  tabs.reorder(2, 0);
  assert.deepEqual(names(), ["c", "a", "b"]);
  assert.equal(active(), "c");
  tabs.reorder(1, 1);
  assert.deepEqual(names(), ["c", "a", "b"]);
  tabs.reorder(0, 2);
  assert.deepEqual(names(), ["a", "b", "c"]);
  assert.notEqual(tabs.store.getState().tabs, before);
});

test("tearing a tab off opens its window at the drop point and removes the tab", async () => {
  const { w, tabs, openNew, names, active } = fakeWindow();
  await openNew("/p/a");
  await openNew("/p/b");
  await openNew("/p/c");
  // The shown one: the neighbour to its left is shown instead (no right neighbour).
  assert.ok(await tabs.detachActive({ x: 400, y: 300 }));
  assert.deepEqual(w.windows, [{ dir: "/p/c", title: "c", x: 400, y: 300 }]);
  assert.deepEqual(names(), ["a", "b"]);
  assert.equal(active(), "b");
  // A background one: its snapshot is saved first if needed and dropped.
  (tabs.snapshotOf(tabs.store.getState().tabs[0].id) as FakeSession).meta.saveState = "unsaved";
  assert.ok(await tabs.detach(tabs.store.getState().tabs[0].id));
  assert.equal(w.log.includes("saveSnapshot a"), true);
  assert.deepEqual(names(), ["b"]);
  assert.equal(active(), "b");
  // The only tab stays, with a toast.
  assert.equal(await tabs.detachActive(), false);
  assert.deepEqual(names(), ["b"]);
  assert.match(w.toasts.at(-1)!, /only project/);
});

test("a tab that cannot move stays: no folder, failed save, blocked window", async () => {
  const shared = fakeWindow();
  await shared.openNew("/p/a");
  await shared.openNew(null, "live");
  assert.equal(await shared.tabs.detachActive(), false);
  assert.match(shared.w.toasts.at(-1)!, /Save a copy/);
  assert.equal(shared.w.windows.length, 0);

  const unsaved = fakeWindow({ saveOk: false });
  await unsaved.openNew("/p/a");
  await unsaved.openNew("/p/b");
  (unsaved.tabs.snapshotOf(unsaved.tabs.store.getState().tabs[0].id) as FakeSession).meta.saveState = "error";
  assert.equal(await unsaved.tabs.detach(unsaved.tabs.store.getState().tabs[0].id), false);
  assert.deepEqual(unsaved.names(), ["a", "b"]);
  assert.match(unsaved.w.toasts.at(-1)!, /Could not save/);

  const blocked = fakeWindow({ openOk: false });
  await blocked.openNew("/p/a");
  await blocked.openNew("/p/b");
  assert.equal(await blocked.tabs.detachActive(), false);
  assert.deepEqual(blocked.names(), ["a", "b"]);
  assert.equal(blocked.active(), "b");
  assert.equal(blocked.w.shown!.meta.name, "b");
  assert.match(blocked.w.toasts.at(-1)!, /pop-ups/);
});

test("release closes a tab another window took; adopt, sync and forget follow the stores", async () => {
  const { w, tabs, openNew, names, active } = fakeWindow();
  await openNew("/p/a");
  await openNew("/p/b");
  assert.ok(await tabs.release(tabs.store.getState().tabs[0].id));
  assert.deepEqual(names(), ["b"]);
  w.shown!.meta.name = "b renamed";
  w.shown!.meta.saveState = "saving";
  tabs.sync();
  assert.equal(tabs.store.getState().tabs[0].name, "b renamed");
  assert.equal(tabs.store.getState().tabs[0].saveState, "saving");
  assert.equal(tabs.adopt(), null, "the shown project already has a tab");
  tabs.forgetActive();
  assert.deepEqual(names(), []);
  w.open("/p/z");
  assert.equal(tabs.adopt()?.name, "z");
  assert.equal(active(), "z");
});

test("the window's page URL carries the project folder", () => {
  const url = projectWindowUrl("http://localhost:1420/?tutorial=1#x", "/home/me/My Chip & co");
  assert.equal(new URL(url).hash, "");
  assert.equal(projectFromUrl(new URL(url).search), "/home/me/My Chip & co");
  assert.equal(projectFromUrl("?project=C%3A%5CUsers%5CJo%20Ann"), "C:\\Users\\Jo Ann");
  assert.equal(projectFromUrl("?project=%20"), null);
  assert.equal(projectFromUrl(""), null);
});

test("window bus: messages for others are ignored, peers come and go", () => {
  const hello: BusMessage = { kind: "hello", from: "w2", title: "amp", projects: [{ dir: "/p/amp", name: "amp" }] };
  assert.equal(forMe(hello, "w1"), true);
  assert.equal(forMe(hello, "w2"), false);
  assert.equal(forMe({ kind: "focus", from: "w2", to: "w3" }, "w1"), false);
  assert.equal(forMe({ kind: "focus", from: "w2", to: "w1" }, "w1"), true);
  const peers = peersAfter({}, hello, 5);
  assert.deepEqual(Object.keys(peers), ["w2"]);
  assert.equal(peers.w2.at, 5);
  assert.deepEqual(peersAfter(peers, { kind: "bye", from: "w2" }, 6), {});
  assert.equal(peersAfter(peers, { kind: "who", from: "w9" }, 6), peers);
});

test("closing the window warns about unsaved work in background tabs too", () => {
  const tabs = [
    { id: "t1", dir: "/p/a", name: "a", pdk: "sky130", saveState: "saved" as const },
    { id: "t2", dir: "/p/b", name: "b", pdk: "sky130", saveState: "error" as const },
  ];
  const base = { hasProject: true, hasDir: true, dir: "/p/a", saveState: "saved" as const, activeJobLabels: [], simRunning: false };
  const guarded = guardWithOtherTabs(base, tabs, "/p/a");
  assert.equal(guarded.saveState, "error");
  assert.equal(guarded.dir, "/p/b");
  assert.deepEqual(guardWithOtherTabs(base, tabs.slice(0, 1), "/p/a"), base);
  // On the start screen with a background tab from a live session: still something to lose.
  const live = guardWithOtherTabs({ ...base, hasProject: false, hasDir: false, dir: null }, [{ dir: null, name: "shared", saveState: "saved" }], null);
  assert.equal(live.hasProject, true);
  assert.equal(live.hasDir, false);
});

test("tab bar geometry: insertion point and tear-off distance", () => {
  assert.equal(insertionIndex([50, 150, 250], 10), 0);
  assert.equal(insertionIndex([50, 150, 250], 160), 2);
  assert.equal(insertionIndex([50, 150, 250], 999), 3);
  const strip = { top: 0, bottom: 32 };
  const view = { width: 1200, height: 800 };
  assert.equal(isTearOff({ x: 300, y: 40 }, strip, view), false);
  assert.equal(isTearOff({ x: 300, y: 32 + TEAR_OFF_PX + 1 }, strip, view), true);
  assert.equal(isTearOff({ x: -5, y: 10 }, strip, view), true);
  assert.equal(isTearOff({ x: 300, y: 900 }, strip, view), true);
});

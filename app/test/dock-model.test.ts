// The docking workspace's tree (src/ui/dock/dock-model.ts), its saved form and the default
// layouts (dock-panels.ts, dock-store.ts). Run with `node --test test/dock-model.test.ts` in app/.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addPanel,
  allPanels,
  dockAtRootEdge,
  dropZoneAt,
  findNode,
  findPanelLeaf,
  findParent,
  leaf,
  makeTree,
  MIN_SHARE,
  movePanel,
  normalizeSizes,
  projectDock,
  pruneTree,
  removePanel,
  reorderTab,
  resetSplitSizes,
  resizeChildren,
  resizeVisible,
  rootEdgeAt,
  sameDock,
  serializeDock,
  deserializeDock,
  setActiveTab,
  setSplitSizes,
  split,
  visibleTree,
  zoneRect,
  type DockNode,
  type DockTree,
  type SplitNode,
} from "../src/ui/dock/dock-model.ts";
import { defaultDock, dockStorageKey, DOCK_PANELS, DOCK_WORKSPACES, isResultPanel, panelIds } from "../src/ui/dock/dock-panels.ts";
import { dockActions, loadDock } from "../src/ui/dock/dock-store.ts";
import { closePopoutWindow, openPopoutWindow, setNativePopoutBridge } from "../src/ui/popout-window.ts";

/** A compact picture of a tree: leaves as `[a,b*]` (active starred), splits as `H(...)` / `V(...)`. */
function shape(n: DockNode | null): string {
  if (!n) return "∅";
  if (n.type === "leaf") return `[${n.tabs.map((t) => (t === n.activeTab ? `${t}*` : t)).join(",")}]`;
  return `${n.direction === "horizontal" ? "H" : "V"}(${n.children.map(shape).join(" ")})`;
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

/** Every split's shares sum to 1, no split has fewer than two children, no panel appears twice. */
function assertTidy(tree: DockTree) {
  const panels = allPanels(tree);
  assert.equal(new Set(panels).size, panels.length, `a panel appears twice: ${panels}`);
  const visit = (n: DockNode | null) => {
    if (!n) return;
    if (n.type === "leaf") {
      assert.ok(n.tabs.length > 0, "empty leaf");
      assert.ok(n.tabs.includes(n.activeTab), "active tab not in leaf");
      return;
    }
    assert.ok(n.children.length >= 2, `split ${n.id} has ${n.children.length} children`);
    assert.equal(n.sizes.length, n.children.length);
    assert.ok(Math.abs(sum(n.sizes) - 1) < 1e-5, `split ${n.id} shares sum to ${sum(n.sizes)}`);
    for (const c of n.children) {
      if (c.type === "split") assert.notEqual(c.direction, n.direction, "same-direction nesting");
      visit(c);
    }
  };
  visit(tree.root);
}

const base = () => makeTree(split("root", "horizontal", [leaf("L", ["a"]), split("mid", "vertical", [leaf("M", ["b"]), leaf("B", ["c", "d"])], [0.7, 0.3]), leaf("R", ["e"])], [0.2, 0.6, 0.2]));

test("normalizeSizes: sums to one, floors tiny shares, survives junk", () => {
  assert.deepEqual(normalizeSizes([1, 1]), [0.5, 0.5]);
  assert.deepEqual(normalizeSizes([]), []);
  assert.deepEqual(normalizeSizes([0, 0, 0, 0]), [0.25, 0.25, 0.25, 0.25]);
  const n = normalizeSizes([1, 0.0001, NaN, -3]);
  assert.ok(Math.abs(sum(n) - 1) < 1e-5);
  assert.ok(n.every((s) => s >= MIN_SHARE - 1e-6), String(n));
  const m = normalizeSizes([100, 1, 1, 1]);
  assert.ok(m.slice(1).every((s) => Math.abs(s - MIN_SHARE) < 1e-6) && Math.abs(m[0] - (1 - 3 * MIN_SHARE)) < 1e-6, String(m));
});

test("pruneTree drops empty leaves, unwraps single children and merges same-direction splits", () => {
  const t = makeTree(
    split("r", "horizontal", [leaf("x", []), split("s", "horizontal", [leaf("p", ["a"]), leaf("q", ["b"])], [0.5, 0.5]), split("v", "vertical", [leaf("y", []), leaf("z", ["c"])])], [0.2, 0.4, 0.4]),
  );
  const p = pruneTree(t);
  assert.equal(shape(p.root), "H([a*] [b*] [c*])");
  assertTidy(p);
  const r = p.root as SplitNode;
  assert.deepEqual(r.sizes, [0.25, 0.25, 0.5]);
  // A tidy tree comes back as the same object.
  assert.equal(pruneTree(p), p);
  // A leaf whose active tab is gone shows its first tab.
  assert.equal(shape(pruneTree(makeTree(leaf("l", ["a", "b"], "zz"))).root), "[a*,b]");
});

test("finding panels, nodes and parents", () => {
  const t = base();
  assert.deepEqual(allPanels(t), ["a", "b", "c", "d", "e"]);
  assert.equal(findPanelLeaf(t, "d")?.id, "B");
  assert.equal(findPanelLeaf(t, "zz"), null);
  assert.equal(findNode(t, "mid")?.type, "split");
  assert.equal(findParent(t, "B")?.id, "mid");
  assert.equal(findParent(t, "root"), null);
});

test("movePanel: into a group, beside a leaf, and a no-op onto itself", () => {
  const t = base();
  // Into R's tabs, at the front.
  const a = movePanel(t, "c", "R", "center", 0);
  assert.equal(shape(a.root), "H([a*] V([b*] [d*]) [c*,e])");
  assertTidy(a);
  // To the right of L: L's row is horizontal, so it goes in beside it, L giving up half its share.
  const b = movePanel(t, "e", "L", "right");
  assert.equal(shape(b.root), "H([a*] [e*] V([b*] [c*,d]))");
  const rb = b.root as SplitNode;
  assert.ok(Math.abs(rb.sizes[0] - rb.sizes[1]) < 1e-6);
  assertTidy(b);
  // Below L: a new vertical split takes L's place.
  const c = movePanel(t, "e", "L", "bottom");
  assert.equal(shape(c.root), "H(V([a*] [e*]) V([b*] [c*,d]))");
  assertTidy(c);
  // Above M, inside a vertical column: inserted into it.
  const d = movePanel(t, "a", "M", "top");
  assert.equal(shape(d.root), "H(V([a*] [b*] [c*,d]) [e*])");
  assertTidy(d);
  // Splitting its own group: d leaves B and sits to its right.
  const e = movePanel(t, "d", "B", "right");
  assert.equal(shape(e.root), "H([a*] V([b*] H([c*] [d*])) [e*])");
  assertTidy(e);
  // A panel alone in its leaf dropped on that leaf's edge: nothing changes.
  assert.equal(movePanel(t, "a", "L", "left"), t);
  // Its own centre: just shown.
  assert.equal(shape(movePanel(t, "d", "B", "center").root), "H([a*] V([b*] [c,d*]) [e*])");
  // Unknown target: nothing changes.
  assert.equal(movePanel(t, "a", "nope", "center"), t);
  // New ids never clash with the existing ones.
  const ids = new Set<string>();
  const collect = (n: DockNode | null) => n && (ids.add(n.id), n.type === "split" && n.children.forEach(collect));
  collect(e.root);
  assert.equal(ids.size, 8);
});

test("dockAtRootEdge spans the whole workspace", () => {
  const t = base();
  const bottom = dockAtRootEdge(t, "a", "bottom");
  assert.equal(shape(bottom.root), "V(H(V([b*] [c*,d]) [e*]) [a*])");
  const r = bottom.root as SplitNode;
  assert.ok(Math.abs(r.sizes[1] - 0.25) < 1e-6);
  assertTidy(bottom);
  const left = dockAtRootEdge(t, "e", "left", 0.3);
  assert.equal(shape(left.root), "H([e*] [a*] V([b*] [c*,d]))");
  assert.ok(Math.abs((left.root as SplitNode).sizes[0] - 0.3) < 1e-6);
  assertTidy(left);
  // Into an empty tree.
  assert.equal(shape(dockAtRootEdge(makeTree(null), "a", "top").root), "[a*]");
});

test("removePanel, addPanel, reorderTab and setActiveTab", () => {
  const t = base();
  const r = removePanel(t, "b");
  assert.equal(shape(r.root), "H([a*] [c*,d] [e*])");
  assertTidy(r);
  assert.equal(removePanel(t, "zz"), t);
  // Removing the shown tab shows the one now in its place.
  assert.equal(shape(removePanel(t, "c").root), "H([a*] V([b*] [d*]) [e*])");
  assert.equal(addPanel(t, "a"), t, "a panel already there stays");
  assert.equal(shape(addPanel(t, "f").root), "H([a*] V([b*] [c*,d]) [e*] [f*])");
  assert.equal(shape(addPanel(t, "f", { leafId: "B", index: 1 }).root), "H([a*] V([b*] [c,f*,d]) [e*])");
  assert.equal(shape(addPanel(makeTree(null), "f").root), "[f*]");
  assert.equal(shape(reorderTab(t, "B", 0, 1).root), "H([a*] V([b*] [d,c*]) [e*])");
  assert.equal(reorderTab(t, "B", 0, 0), t);
  assert.equal(reorderTab(t, "B", 7, 0), t);
  assert.equal(shape(setActiveTab(t, "d").root), "H([a*] V([b*] [c,d*]) [e*])");
  assert.equal(setActiveTab(t, "c"), t);
});

test("split sizes: set, reset to defaults, resize the drawn children only", () => {
  const t = base();
  const s = setSplitSizes(t, "root", [1, 2, 1]);
  assert.deepEqual((s.root as SplitNode).sizes, [0.25, 0.5, 0.25]);
  assert.equal(setSplitSizes(t, "root", [1, 2]), t, "wrong length ignored");
  assert.equal(setSplitSizes(t, "L", [1]), t, "a leaf has no sizes");
  assert.deepEqual((resetSplitSizes(s, "root", t).root as SplitNode).sizes, [0.2, 0.6, 0.2]);
  const other = makeTree(split("root", "horizontal", [leaf("x", ["a"]), leaf("y", ["b"])]));
  assert.deepEqual((resetSplitSizes(s, "root", other).root as SplitNode).sizes.map((x) => Math.round(x * 1000) / 1000), [0.333, 0.333, 0.333]);
  // Children 0 and 2 share what they had (0.4) as 1:3; the middle keeps its 0.6.
  const rc = resizeChildren(t, "root", [0, 2], [1, 3]);
  assert.deepEqual((rc.root as SplitNode).sizes, [0.1, 0.6, 0.3]);
  // With the right panel hidden, the drawn split has two children; the hidden one keeps its share.
  const rv = resizeVisible(t, "root", new Set(["e"]), [0.5, 0.5]);
  assert.deepEqual((rv.root as SplitNode).sizes, [0.4, 0.4, 0.2]);
  assert.equal(resizeVisible(t, "root", new Set(["e"]), [1, 1, 1]), t);
});

test("visibleTree and projectDock: hidden panels keep their place; a collapsed group stays as a bar", () => {
  const t = base();
  assert.equal(visibleTree(t.root, new Set()), t.root);
  assert.equal(shape(visibleTree(t.root, new Set(["a", "e"]))), "V([b*] [c*,d])");
  assert.equal(shape(visibleTree(t.root, new Set(["c"]))), "H([a*] V([b*] [d*]) [e*])");
  assert.equal(visibleTree(t.root, new Set(["a", "b", "c", "d", "e"])), null);
  // Hiding never changes the tree: shown again, everything is where it was.
  assert.equal(shape(t.root), "H([a*] V([b*] [c*,d]) [e*])");

  // The results group (c, d) hidden but collapsed: in its column it stays as a slim bar.
  const p = projectDock(t.root, new Set(["c", "d"]), new Set(["c", "d"]))!;
  assert.equal(shape(p), "H([a*] V([b*] [c*,d]) [e*])");
  const col = (p as SplitNode).children[1] as SplitNode & { indices: number[] };
  assert.equal((col.children[1] as { collapsed: boolean }).collapsed, true);
  assert.deepEqual((p as { indices: number[] }).indices, [0, 1, 2]);
  // In a row (not a column) a collapsed group is hidden like the rest.
  const row = makeTree(split("r", "horizontal", [leaf("x", ["a"]), leaf("y", ["c"])]));
  assert.equal(shape(projectDock(row.root, new Set(["c"]), new Set(["c"]))), "[a*]");
  // Indices map the drawn children back to the tree's.
  const q = projectDock(t.root, new Set(["a"]))! as SplitNode & { indices: number[] };
  assert.deepEqual(q.indices, [1, 2]);
});

test("drop zones and workspace edges", () => {
  const r = { left: 100, top: 100, width: 200, height: 100 };
  assert.equal(dropZoneAt(r, 200, 150), "center");
  assert.equal(dropZoneAt(r, 105, 150), "left");
  assert.equal(dropZoneAt(r, 295, 150), "right");
  assert.equal(dropZoneAt(r, 200, 102), "top");
  assert.equal(dropZoneAt(r, 200, 198), "bottom");
  assert.equal(dropZoneAt(r, 50, 150), null);
  assert.equal(dropZoneAt({ ...r, width: 0 }, 100, 150), null);
  assert.equal(rootEdgeAt(r, 110, 150, 16), "left");
  assert.equal(rootEdgeAt(r, 200, 190, 16), "bottom");
  assert.equal(rootEdgeAt(r, 200, 150, 16), null);
  assert.equal(rootEdgeAt(r, 99, 150, 16), null);
  assert.deepEqual(zoneRect(r, "right"), { left: 200, top: 100, width: 100, height: 100 });
  assert.deepEqual(zoneRect(r, "top", 0.25), { left: 100, top: 100, width: 200, height: 25 });
  assert.deepEqual(zoneRect(r, "center"), r);
});

test("saved layouts round-trip, and bad or old ones fall back or migrate", () => {
  const defaults = base();
  const known = ["a", "b", "c", "d", "e"];
  const moved = movePanel(dockAtRootEdge(defaults, "a", "bottom"), "e", "B", "center");
  const back = deserializeDock(serializeDock(moved), known, defaults);
  assert.ok(sameDock(back, moved));
  assert.ok(back.seq >= moved.seq, "new ids keep counting from where they were");
  for (const junk of [null, "", "{", "42", '{"version":2,"root":null}', '{"version":1,"root":{"type":"blob","id":"x"}}']) assert.equal(deserializeDock(junk, known, defaults), defaults, String(junk));
  // A panel the workspace dropped goes; a duplicate is kept once; a gained panel goes beside its group-mate.
  const saved = JSON.stringify({
    version: 1,
    seq: 3,
    root: { type: "split", id: "root", direction: "horizontal", sizes: [1, 1, "x"], children: [{ type: "leaf", id: "L", tabs: ["a", "gone", "b"], activeTab: "b" }, { type: "leaf", id: "B", tabs: ["c", "a"], activeTab: "c" }, { type: "leaf", id: "L", tabs: ["e"] }] },
  });
  const t = deserializeDock(saved, known, defaults);
  assertTidy(t);
  assert.equal(shape(t.root), "H([a,b*] [c*,d] [e*])");
  assert.deepEqual(new Set(allPanels(t)), new Set(known));
  assert.equal(allPanels(t).filter((p) => p === "a").length, 1);
  assert.ok(!allPanels(t).includes("gone"));
  // d was missing: it joins c (its mate in the defaults) without taking the shown tab.
  const dLeaf = findPanelLeaf(t, "d")!;
  assert.ok(dLeaf.tabs.includes("c"));
  assert.equal(dLeaf.activeTab, "c");
  // e had a clashing node id so it was dropped, then restored along the right edge.
  assert.ok(findPanelLeaf(t, "e"));
});

test("default layouts: every workspace's panels once, tidy, and its fixed panel in place", () => {
  for (const ws of DOCK_WORKSPACES) {
    const d = defaultDock(ws);
    assertTidy(d);
    assert.deepEqual([...allPanels(d)].sort(), [...panelIds(ws)].sort(), ws);
    assert.equal(dockStorageKey(ws), `latchworks.dock.v1.${ws}`);
    const fixed = DOCK_PANELS[ws].filter((p) => p.fixed);
    assert.equal(fixed.length, 1, `${ws} has one fixed main panel`);
  }
  assert.equal(shape(defaultDock("schematic").root), "H([browser*] V([schematic*] [checks*,waves,op,specs]) [properties*,tune])");
  assert.ok(isResultPanel("waves") && !isResultPanel("browser"));
});

test("loadDock reads the saved layout from storage, and the defaults without one", () => {
  const moved = dockAtRootEdge(defaultDock("layout"), "layout-console", "right");
  const store = new Map([[dockStorageKey("layout"), serializeDock(moved)]]);
  const fake = { getItem: (k: string) => store.get(k) ?? null };
  assert.ok(sameDock(loadDock("layout", fake), moved));
  assert.ok(sameDock(loadDock("digital", fake), defaultDock("digital")));
  assert.ok(sameDock(loadDock("schematic", null), defaultDock("schematic")));
  const broken = { getItem: () => "{not json" };
  assert.ok(sameDock(loadDock("schematic", broken), defaultDock("schematic")));
});

test("docking a pop-out closes the native OS window in the desktop app, and falls back to window.close() otherwise", async () => {
  const makeFakeChild = () => {
    let closed = false;
    let jsCloseCalls = 0;
    const head = {
      querySelectorAll: () => [],
      appendChild: () => {},
    };
    const body = {
      innerHTML: "",
      className: "",
      appendChild: () => {},
    };
    const doc = {
      title: "",
      documentElement: { dataset: {} as Record<string, string> },
      head,
      body,
      createElement: () => ({ id: "", style: {} }),
    };
    const child = {
      get closed() {
        return closed;
      },
      close() {
        jsCloseCalls++;
        closed = true;
      },
      focus() {},
      document: doc,
    } as unknown as Window;
    return { child, jsCloseCalls: () => jsCloseCalls };
  };

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const opened: ReturnType<typeof makeFakeChild>[] = [];
  (globalThis as unknown as { document: unknown }).document = {
    documentElement: { dataset: {} },
    head: { querySelectorAll: () => [] },
  };
  (globalThis as unknown as { window: unknown }).window = {
    screen: { availWidth: 1600, availHeight: 1000 },
    screenX: 0,
    screenY: 0,
    outerWidth: 1200,
    outerHeight: 800,
    addEventListener: () => {},
    open: () => {
      const f = makeFakeChild();
      opened.push(f);
      return f.child;
    },
  };

  try {
    // 1. Desktop app: docking via dockActions.dock closes the native Tauri window by label.
    const nativeClosed: string[] = [];
    const queue = ["popout-1", "popout-2"];
    setNativePopoutBridge({
      isDesktop: () => true,
      claim: async () => queue.shift() ?? null,
      close: async (label) => {
        nativeClosed.push(label);
      },
    });

    const w1 = openPopoutWindow({ name: "lw-dock-schematic-browser", title: "Browser", width: 380, height: 680 });
    assert.ok(w1);
    dockActions.setPopped("schematic", "browser", w1);
    dockActions.dock("schematic", "browser");
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(nativeClosed, ["popout-1"]);
    assert.equal(opened[0].jsCloseCalls(), 0, "native close handles the OS window without tearing down only the webview");
    assert.equal(dockActions.isPopped("schematic", "browser"), false);

    // 2. Desktop app: Reset layout also closes popped-out panels via the native bridge.
    const w2 = openPopoutWindow({ name: "lw-dock-schematic-properties", title: "Properties", width: 380, height: 680 });
    assert.ok(w2);
    dockActions.setPopped("schematic", "properties", w2);
    dockActions.reset("schematic");
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(nativeClosed, ["popout-1", "popout-2"]);
    assert.equal(opened[1].jsCloseCalls(), 0);

    // 3. Desktop app fallback: if native close fails, fall back to child.close().
    setNativePopoutBridge({
      isDesktop: () => true,
      claim: async () => "popout-3",
      close: async () => {
        throw new Error("ipc failed");
      },
    });
    const w3 = openPopoutWindow({ name: "lw-dock-schematic-browser", title: "Browser", width: 380, height: 680 });
    assert.ok(w3);
    closePopoutWindow(w3);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(opened[2].jsCloseCalls(), 1);

    // 4. Plain browser: closes synchronously via child.close().
    setNativePopoutBridge({
      isDesktop: () => false,
      claim: async () => "should-not-be-called",
      close: async () => {
        throw new Error("should not call native close in browser");
      },
    });
    const w4 = openPopoutWindow({ name: "lw-dock-schematic-browser", title: "Browser", width: 380, height: 680 });
    assert.ok(w4);
    closePopoutWindow(w4);
    assert.equal(opened[3].jsCloseCalls(), 1);
  } finally {
    setNativePopoutBridge(null);
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
  }
});

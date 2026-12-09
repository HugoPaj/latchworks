// The docking workspace's layout as a tree: splits (a row or a column of children, each with
// its share of the space) and leaves (a group of panels shown as tabs, one at a time). Every
// operation here is pure and deterministic: it returns a new tree and leaves its input alone,
// so the store, the renderer and the tests share it (app/test/dock-model.test.ts).
//
// Panels are never dropped from the tree to hide them: a hidden or popped-out panel keeps its
// place, and `visibleTree` gives what is drawn. Showing it again puts it back where it was.

export type DockPanelId = string;
/** "horizontal": children side by side (a row); "vertical": stacked (a column). */
export type DockDirection = "horizontal" | "vertical";
export type DockEdge = "left" | "right" | "top" | "bottom";
export type DockZone = DockEdge | "center";

export interface LeafNode {
  type: "leaf";
  id: string;
  tabs: DockPanelId[];
  activeTab: DockPanelId;
}

export interface SplitNode {
  type: "split";
  id: string;
  direction: DockDirection;
  children: DockNode[];
  /** Each child's share of the split, summing to 1. */
  sizes: number[];
}

export type DockNode = LeafNode | SplitNode;

export interface DockTree {
  version: 1;
  root: DockNode | null;
  /** The next number for a generated node id (`n<seq>`), so ids are deterministic. */
  seq: number;
}

export const DOCK_VERSION = 1;
/** The share a panel docked at an edge of the whole workspace takes. */
export const ROOT_EDGE_SHARE = 0.25;
/** A split never gives a child less than this share. */
export const MIN_SHARE = 0.04;

// ---------- building ----------

export function leaf(id: string, tabs: DockPanelId[], activeTab?: DockPanelId): LeafNode {
  return { type: "leaf", id, tabs: [...tabs], activeTab: activeTab && tabs.includes(activeTab) ? activeTab : (tabs[0] ?? "") };
}

export function split(id: string, direction: DockDirection, children: DockNode[], sizes?: number[]): SplitNode {
  return { type: "split", id, direction, children, sizes: normalizeSizes(sizes && sizes.length === children.length ? sizes : children.map(() => 1)) };
}

export function makeTree(root: DockNode | null): DockTree {
  return { version: DOCK_VERSION, root, seq: nextSeqFor(root) };
}

/** Shares that are finite, at least MIN_SHARE (when they can be) and sum to 1. */
export function normalizeSizes(sizes: readonly number[]): number[] {
  if (!sizes.length) return [];
  const clean = sizes.map((s) => (Number.isFinite(s) && s > 0 ? s : 0));
  const total = clean.reduce((a, b) => a + b, 0);
  if (total <= 0) return sizes.map(() => 1 / sizes.length);
  const out = clean.map((s) => s / total);
  // Shares under the floor are raised to it; the others give up what that takes, in proportion
  // (repeated, since scaling them down may bring another under the floor).
  const floor = Math.min(MIN_SHARE, 1 / sizes.length);
  const pinned = new Set<number>();
  for (let pass = 0; pass < sizes.length; pass++) {
    const low = out.flatMap((s, i) => (!pinned.has(i) && s < floor ? [i] : []));
    if (!low.length) break;
    low.forEach((i) => pinned.add(i));
    const free = out.map((_, i) => i).filter((i) => !pinned.has(i));
    const freeTotal = free.reduce((a, i) => a + out[i], 0);
    const room = 1 - pinned.size * floor;
    pinned.forEach((i) => (out[i] = floor));
    free.forEach((i) => (out[i] = freeTotal > 0 ? (out[i] / freeTotal) * room : room / free.length));
  }
  return out.map(round6);
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

function nextSeqFor(root: DockNode | null): number {
  let max = 0;
  walk(root, (n) => {
    const m = /^n(\d+)$/.exec(n.id);
    if (m) max = Math.max(max, Number(m[1]));
  });
  return max + 1;
}

function newId(tree: DockTree): [string, DockTree] {
  return [`n${tree.seq}`, { ...tree, seq: tree.seq + 1 }];
}

// ---------- reading ----------

export function walk(node: DockNode | null, fn: (n: DockNode, parent: SplitNode | null) => void, parent: SplitNode | null = null) {
  if (!node) return;
  fn(node, parent);
  if (node.type === "split") for (const c of node.children) walk(c, fn, node);
}

/** Every panel in the tree, in reading order. */
export function allPanels(tree: DockTree | DockNode | null): DockPanelId[] {
  const root = tree && "version" in tree ? tree.root : (tree as DockNode | null);
  const out: DockPanelId[] = [];
  walk(root, (n) => n.type === "leaf" && out.push(...n.tabs));
  return out;
}

export function findNode(tree: DockTree, id: string): DockNode | null {
  let found: DockNode | null = null;
  walk(tree.root, (n) => {
    if (!found && n.id === id) found = n;
  });
  return found;
}

export function findPanelLeaf(tree: DockTree, panelId: DockPanelId): LeafNode | null {
  let found: LeafNode | null = null;
  walk(tree.root, (n) => {
    if (!found && n.type === "leaf" && n.tabs.includes(panelId)) found = n;
  });
  return found;
}

export function findParent(tree: DockTree, id: string): SplitNode | null {
  let found: SplitNode | null = null;
  walk(tree.root, (n, parent) => {
    if (!found && n.id === id) found = parent;
  });
  return found;
}

// ---------- rewriting ----------

/** The tree with `fn` applied to every node bottom up; `fn` may return null to drop a node. */
function mapNodes(node: DockNode | null, fn: (n: DockNode) => DockNode | null): DockNode | null {
  if (!node) return null;
  if (node.type === "leaf") return fn(node);
  const kids: DockNode[] = [];
  const sizes: number[] = [];
  let changed = false;
  node.children.forEach((c, i) => {
    const m = mapNodes(c, fn);
    if (m !== c) changed = true;
    if (m) {
      kids.push(m);
      sizes.push(node.sizes[i] ?? 0);
    }
  });
  const next: SplitNode = changed ? { ...node, children: kids, sizes } : node;
  return fn(next);
}

function replaceNode(root: DockNode | null, id: string, make: (n: DockNode) => DockNode | null): DockNode | null {
  return mapNodes(root, (n) => (n.id === id ? make(n) : n));
}

/**
 * Tidies the tree: empty leaves go, a leaf's active tab is one of its tabs, an empty split goes,
 * a split of one child becomes that child, a split inside a split of the same direction is
 * merged into it, and every split's shares sum to 1.
 */
export function pruneTree(tree: DockTree): DockTree {
  const root = pruneNode(tree.root);
  return root === tree.root ? tree : { ...tree, root };
}

function pruneNode(node: DockNode | null): DockNode | null {
  if (!node) return null;
  if (node.type === "leaf") {
    const tabs = node.tabs.filter((t, i) => t && node.tabs.indexOf(t) === i);
    if (!tabs.length) return null;
    const activeTab = tabs.includes(node.activeTab) ? node.activeTab : tabs[0];
    return tabs.length === node.tabs.length && activeTab === node.activeTab ? node : { ...node, tabs, activeTab };
  }
  const kids: DockNode[] = [];
  const sizes: number[] = [];
  let changed = false;
  node.children.forEach((c, i) => {
    const p = pruneNode(c);
    const share = node.sizes[i] ?? 0;
    if (p !== c) changed = true;
    if (!p) return;
    if (p.type === "split" && p.direction === node.direction) {
      changed = true;
      p.children.forEach((g, j) => {
        kids.push(g);
        sizes.push(share * (p.sizes[j] ?? 0));
      });
    } else {
      kids.push(p);
      sizes.push(share);
    }
  });
  if (!kids.length) return null;
  if (kids.length === 1) return kids[0];
  const norm = normalizeSizes(sizes);
  if (!changed && norm.every((s, i) => Math.abs(s - node.sizes[i]) < 1e-9)) return node;
  return { ...node, children: kids, sizes: norm };
}

/** Takes the panel out of its leaf (the tree is pruned). */
export function removePanel(tree: DockTree, panelId: DockPanelId): DockTree {
  return pruneTree(detach(tree, panelId));
}

/** The panel out of its leaf, without pruning (so the other node ids stay put). */
function detach(tree: DockTree, panelId: DockPanelId): DockTree {
  const at = findPanelLeaf(tree, panelId);
  if (!at) return tree;
  const root = replaceNode(tree.root, at.id, (n) => {
    const l = n as LeafNode;
    const i = l.tabs.indexOf(panelId);
    const tabs = l.tabs.filter((t) => t !== panelId);
    const activeTab = l.activeTab === panelId ? (tabs[Math.min(i, tabs.length - 1)] ?? "") : l.activeTab;
    return { ...l, tabs, activeTab };
  });
  return { ...tree, root };
}

const edgeDirection = (edge: DockEdge): DockDirection => (edge === "left" || edge === "right" ? "horizontal" : "vertical");
const edgeFirst = (edge: DockEdge) => edge === "left" || edge === "top";

/**
 * Moves (or adds) a panel next to a leaf: `center` makes it one of that leaf's tabs (at `index`,
 * else last), an edge splits the leaf and puts the panel on that side. Dropping a panel on the
 * edge of the leaf it is alone in changes nothing.
 */
export function movePanel(tree: DockTree, panelId: DockPanelId, targetLeafId: string, zone: DockZone, index?: number): DockTree {
  const target = findNode(tree, targetLeafId);
  if (!target || target.type !== "leaf") return tree;
  const source = findPanelLeaf(tree, panelId);
  if (source && source.id === target.id) {
    if (zone === "center") return index === undefined ? setActiveTab(tree, panelId) : reorderTab(tree, target.id, source.tabs.indexOf(panelId), index);
    if (source.tabs.length === 1) return tree;
  }
  let t = detach(tree, panelId);
  if (zone === "center") {
    const root = replaceNode(t.root, target.id, (n) => {
      const l = n as LeafNode;
      const tabs = [...l.tabs];
      const at = index === undefined ? tabs.length : Math.max(0, Math.min(tabs.length, index));
      tabs.splice(at, 0, panelId);
      return { ...l, tabs, activeTab: panelId };
    });
    return pruneTree({ ...t, root });
  }
  let leafId: string;
  [leafId, t] = newId(t);
  const fresh = leaf(leafId, [panelId]);
  const direction = edgeDirection(zone);
  const first = edgeFirst(zone);
  const parent = findParent(t, target.id);
  if (parent && parent.direction === direction) {
    // Beside the target in its own row or column: the target gives up half of its share.
    const root = replaceNode(t.root, parent.id, (n) => {
      const p = n as SplitNode;
      const i = p.children.findIndex((c) => c.id === target.id);
      const share = p.sizes[i] ?? 1 / p.children.length;
      const children = [...p.children];
      const sizes = [...p.sizes];
      sizes[i] = share / 2;
      children.splice(first ? i : i + 1, 0, fresh);
      sizes.splice(first ? i : i + 1, 0, share / 2);
      return { ...p, children, sizes: normalizeSizes(sizes) };
    });
    return pruneTree({ ...t, root });
  }
  let splitId: string;
  [splitId, t] = newId(t);
  const root = replaceNode(t.root, target.id, (n) => split(splitId, direction, first ? [fresh, n] : [n, fresh], [0.5, 0.5]));
  return pruneTree({ ...t, root });
}

/** Docks a panel along a whole edge of the workspace (full width at the top or bottom, full height at the sides). */
export function dockAtRootEdge(tree: DockTree, panelId: DockPanelId, edge: DockEdge, share = ROOT_EDGE_SHARE): DockTree {
  let t = pruneTree(detach(tree, panelId));
  let leafId: string;
  [leafId, t] = newId(t);
  const fresh = leaf(leafId, [panelId]);
  if (!t.root) return { ...t, root: fresh };
  const direction = edgeDirection(edge);
  const first = edgeFirst(edge);
  const s = Math.min(0.8, Math.max(0.08, share));
  if (t.root.type === "split" && t.root.direction === direction) {
    const r = t.root;
    const scaled = r.sizes.map((x) => x * (1 - s));
    const children = first ? [fresh, ...r.children] : [...r.children, fresh];
    const sizes = first ? [s, ...scaled] : [...scaled, s];
    return pruneTree({ ...t, root: { ...r, children, sizes: normalizeSizes(sizes) } });
  }
  let splitId: string;
  [splitId, t] = newId(t);
  const root = split(splitId, direction, first ? [fresh, t.root!] : [t.root!, fresh], first ? [s, 1 - s] : [1 - s, s]);
  return pruneTree({ ...t, root });
}

/**
 * Adds a panel the tree does not have: as a tab of `leafId` (or beside it at `zone`), else
 * along `edge` of the workspace (right by default). A panel already there is left where it is.
 */
export function addPanel(tree: DockTree, panelId: DockPanelId, opts: { leafId?: string; zone?: DockZone; edge?: DockEdge; index?: number } = {}): DockTree {
  if (findPanelLeaf(tree, panelId)) return tree;
  if (!tree.root) {
    const [id, t] = newId(tree);
    return { ...t, root: leaf(id, [panelId]) };
  }
  if (opts.leafId && findNode(tree, opts.leafId)?.type === "leaf") return movePanel(tree, panelId, opts.leafId, opts.zone ?? "center", opts.index);
  return dockAtRootEdge(tree, panelId, opts.edge ?? "right");
}

/** Moves a leaf's tab from one position to another. */
export function reorderTab(tree: DockTree, leafId: string, from: number, to: number): DockTree {
  const l = findNode(tree, leafId);
  if (!l || l.type !== "leaf" || from < 0 || from >= l.tabs.length) return tree;
  const dest = Math.max(0, Math.min(l.tabs.length - 1, to));
  if (dest === from) return tree;
  const tabs = [...l.tabs];
  const [moved] = tabs.splice(from, 1);
  tabs.splice(dest, 0, moved);
  return { ...tree, root: replaceNode(tree.root, leafId, () => ({ ...l, tabs })) };
}

/** Shows the panel in its leaf. */
export function setActiveTab(tree: DockTree, panelId: DockPanelId): DockTree {
  const l = findPanelLeaf(tree, panelId);
  if (!l || l.activeTab === panelId) return tree;
  return { ...tree, root: replaceNode(tree.root, l.id, () => ({ ...l, activeTab: panelId })) };
}

/** Sets a split's shares (normalized); a list of the wrong length is ignored. */
export function setSplitSizes(tree: DockTree, splitId: string, sizes: readonly number[]): DockTree {
  const s = findNode(tree, splitId);
  if (!s || s.type !== "split" || sizes.length !== s.children.length) return tree;
  return { ...tree, root: replaceNode(tree.root, splitId, () => ({ ...s, sizes: normalizeSizes(sizes) })) };
}

/** A split's shares as in `defaults` when it has the same children there, else equal shares (double-click on a splitter). */
export function resetSplitSizes(tree: DockTree, splitId: string, defaults: DockTree): DockTree {
  const s = findNode(tree, splitId);
  if (!s || s.type !== "split") return tree;
  const d = findNode(defaults, splitId);
  const sizes = d && d.type === "split" && d.children.length === s.children.length ? d.sizes : s.children.map(() => 1);
  return setSplitSizes(tree, splitId, sizes);
}

// ---------- what is drawn ----------

/** The tree with only the panels that are not hidden (or popped out): what the renderer draws. */
export function visibleTree(root: DockNode | null, hidden: ReadonlySet<DockPanelId>): DockNode | null {
  if (!root) return null;
  if (!hidden.size) return root;
  if (root.type === "leaf") {
    const tabs = root.tabs.filter((t) => !hidden.has(t));
    if (!tabs.length) return null;
    if (tabs.length === root.tabs.length) return root;
    return { ...root, tabs, activeTab: tabs.includes(root.activeTab) ? root.activeTab : tabs[Math.max(0, Math.min(tabs.length - 1, root.tabs.indexOf(root.activeTab)))] ?? tabs[0] };
  }
  const kids: DockNode[] = [];
  const sizes: number[] = [];
  root.children.forEach((c, i) => {
    const v = visibleTree(c, hidden);
    if (v) {
      kids.push(v);
      sizes.push(root.sizes[i] ?? 0);
    }
  });
  if (!kids.length) return null;
  if (kids.length === 1) return kids[0];
  return { ...root, children: kids, sizes: normalizeSizes(sizes) };
}

export interface ProjectedLeaf extends LeafNode {
  /** Every tab of the group is hidden but the group stays as a slim tab bar (it sits in a column). */
  collapsed: boolean;
}
export interface ProjectedSplit extends SplitNode {
  children: ProjectedNode[];
  /** Each drawn child's index among the tree split's children. */
  indices: number[];
}
export type ProjectedNode = ProjectedLeaf | ProjectedSplit;

/**
 * What the renderer draws: `visibleTree` with each split's children mapped back to the tree
 * (`indices`), and groups of only `collapsed` panels kept as a slim tab bar where they sit in a
 * column (elsewhere they are hidden like the rest).
 */
export function projectDock(root: DockNode | null, hidden: ReadonlySet<DockPanelId>, collapsed: ReadonlySet<DockPanelId> = new Set(), parent: DockDirection | null = null): ProjectedNode | null {
  if (!root) return null;
  if (root.type === "leaf") {
    const tabs = root.tabs.filter((t) => !hidden.has(t));
    if (tabs.length) {
      const activeTab = tabs.includes(root.activeTab) ? root.activeTab : (tabs[Math.max(0, Math.min(tabs.length - 1, root.tabs.indexOf(root.activeTab)))] ?? tabs[0]);
      return { ...root, tabs, activeTab, collapsed: false };
    }
    const bar = root.tabs.filter((t) => collapsed.has(t));
    if (!bar.length || parent !== "vertical") return null;
    return { ...root, tabs: bar, activeTab: bar.includes(root.activeTab) ? root.activeTab : bar[0], collapsed: true };
  }
  const kids: ProjectedNode[] = [];
  const sizes: number[] = [];
  const indices: number[] = [];
  root.children.forEach((c, i) => {
    const v = projectDock(c, hidden, collapsed, root.direction);
    if (v) {
      kids.push(v);
      sizes.push(root.sizes[i] ?? 0);
      indices.push(i);
    }
  });
  if (!kids.length) return null;
  if (kids.length === 1) {
    const only = kids[0];
    // A slim bar alone has nothing to sit beside.
    if (only.type === "leaf" && only.collapsed && parent !== "vertical") return null;
    return only;
  }
  if (kids.every((k) => k.type === "leaf" && k.collapsed) && parent !== null && parent !== "vertical") return null;
  return { ...root, children: kids, sizes: normalizeSizes(sizes), indices };
}

/** Sets the shares of some of a split's children (by index), the others keeping theirs. */
export function resizeChildren(tree: DockTree, splitId: string, indices: readonly number[], shares: readonly number[]): DockTree {
  const s = findNode(tree, splitId);
  if (!s || s.type !== "split" || indices.length !== shares.length || indices.some((i) => i < 0 || i >= s.children.length)) return tree;
  const together = indices.reduce((a, i) => a + s.sizes[i], 0) || 1;
  const vis = normalizeSizes(shares);
  const sizes = [...s.sizes];
  indices.forEach((i, k) => (sizes[i] = vis[k] * together));
  return setSplitSizes(tree, splitId, sizes);
}

/**
 * Applies shares set on the drawn (visible) split back to the tree: the visible children share
 * what they had together, the hidden ones keep their own share for when they come back.
 */
export function resizeVisible(tree: DockTree, splitId: string, hidden: ReadonlySet<DockPanelId>, visibleSizes: readonly number[]): DockTree {
  const s = findNode(tree, splitId);
  if (!s || s.type !== "split") return tree;
  const idx = s.children.flatMap((c, i) => (visibleTree(c, hidden) ? [i] : []));
  if (idx.length !== visibleSizes.length) return tree;
  return resizeChildren(tree, splitId, idx, visibleSizes);
}

/** Where in a leaf's box a drop at (x, y) lands: near an edge splits that side, the middle joins its tabs. */
export function dropZoneAt(rect: { left: number; top: number; width: number; height: number }, x: number, y: number, edgeFraction = 0.28): DockZone | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const fx = (x - rect.left) / rect.width;
  const fy = (y - rect.top) / rect.height;
  if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null;
  const d: [DockZone, number][] = [
    ["left", fx],
    ["right", 1 - fx],
    ["top", fy],
    ["bottom", 1 - fy],
  ];
  d.sort((a, b) => a[1] - b[1]);
  return d[0][1] < edgeFraction ? d[0][0] : "center";
}

/** The workspace edge a pointer within `margin` px of it docks to, or null. */
export function rootEdgeAt(rect: { left: number; top: number; width: number; height: number }, x: number, y: number, margin = 22): DockEdge | null {
  const dl = x - rect.left;
  const dr = rect.left + rect.width - x;
  const dt = y - rect.top;
  const db = rect.top + rect.height - y;
  if (Math.min(dl, dr, dt, db) < 0) return null;
  const d: [DockEdge, number][] = [
    ["left", dl],
    ["right", dr],
    ["top", dt],
    ["bottom", db],
  ];
  d.sort((a, b) => a[1] - b[1]);
  return d[0][1] <= margin ? d[0][0] : null;
}

/** The part of a box a drop zone covers (for the highlight drawn while dragging). */
export function zoneRect(rect: { left: number; top: number; width: number; height: number }, zone: DockZone, share = 0.5) {
  const { left, top, width, height } = rect;
  switch (zone) {
    case "left":
      return { left, top, width: width * share, height };
    case "right":
      return { left: left + width * (1 - share), top, width: width * share, height };
    case "top":
      return { left, top, width, height: height * share };
    case "bottom":
      return { left, top: top + height * (1 - share), width, height: height * share };
    default:
      return { left, top, width, height };
  }
}

// ---------- saving ----------

export function serializeDock(tree: DockTree): string {
  return JSON.stringify(tree);
}

function readNode(v: unknown, seen: Set<string>, ids: Set<string>, known: ReadonlySet<string>, depth = 0): DockNode | null {
  if (!v || typeof v !== "object" || depth > 32) return null;
  const o = v as Record<string, unknown>;
  const id = typeof o.id === "string" && o.id && !ids.has(o.id) ? o.id : null;
  if (!id) return null;
  ids.add(id);
  if (o.type === "leaf") {
    if (!Array.isArray(o.tabs)) return null;
    const tabs = o.tabs.filter((t): t is string => typeof t === "string" && known.has(t) && !seen.has(t));
    tabs.forEach((t) => seen.add(t));
    return leaf(id, tabs, typeof o.activeTab === "string" ? o.activeTab : undefined);
  }
  if (o.type === "split") {
    if ((o.direction !== "horizontal" && o.direction !== "vertical") || !Array.isArray(o.children)) return null;
    const kids: DockNode[] = [];
    const sizes: number[] = [];
    const raw = Array.isArray(o.sizes) ? o.sizes : [];
    o.children.forEach((c, i) => {
      const n = readNode(c, seen, ids, known, depth + 1);
      if (n) {
        kids.push(n);
        sizes.push(typeof raw[i] === "number" ? (raw[i] as number) : 1);
      }
    });
    return { type: "split", id, direction: o.direction, children: kids, sizes };
  }
  return null;
}

/**
 * Reads a saved tree. Panels the workspace no longer has are dropped, duplicates kept once, and
 * panels it has gained since are put where the defaults have them (beside a panel they share a
 * group with there, else along the right edge). Anything unreadable gives the defaults.
 */
export function deserializeDock(text: string | null | undefined, known: readonly DockPanelId[], defaults: DockTree): DockTree {
  if (!text) return defaults;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return defaults;
  }
  if (!raw || typeof raw !== "object") return defaults;
  const o = raw as Record<string, unknown>;
  if (o.version !== DOCK_VERSION) return defaults;
  const knownSet = new Set(known);
  const seen = new Set<string>();
  const root = readNode(o.root, seen, new Set(), knownSet);
  if (!root) return defaults;
  let tree: DockTree = pruneTree({ version: DOCK_VERSION, root, seq: 1 });
  tree = { ...tree, seq: Math.max(typeof o.seq === "number" && Number.isFinite(o.seq) ? Math.floor(o.seq) : 1, nextSeqFor(tree.root)) };
  return restoreMissing(tree, known, defaults);
}

/** Adds the `known` panels the tree lacks, each beside a panel it shares a group with in `defaults`. */
export function restoreMissing(tree: DockTree, known: readonly DockPanelId[], defaults: DockTree): DockTree {
  let t = tree;
  for (const id of known) {
    if (findPanelLeaf(t, id)) continue;
    const home = findPanelLeaf(defaults, id);
    const mate = home?.tabs.find((m) => m !== id && findPanelLeaf(t, m));
    const mateLeaf = mate ? findPanelLeaf(t, mate) : null;
    t = mateLeaf ? addPanel(t, id, { leafId: mateLeaf.id, zone: "center" }) : addPanel(t, id, { edge: "right" });
    // Adding makes it the shown tab; the group keeps showing what it showed.
    if (mateLeaf) t = { ...t, root: replaceNode(t.root, mateLeaf.id, (n) => ({ ...(n as LeafNode), activeTab: mateLeaf.activeTab })) };
  }
  return t;
}

/** Whether two trees lay the panels out the same (ids, order, groups, directions and shares). */
export function sameDock(a: DockTree, b: DockTree): boolean {
  return serializeDock({ ...a, seq: 0 }) === serializeDock({ ...b, seq: 0 });
}

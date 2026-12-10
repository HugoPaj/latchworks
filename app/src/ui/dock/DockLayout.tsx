// Draws a workspace's dock tree: splits with draggable dividers, leaves with a compact tab bar,
// and the panels themselves. Dragging a tab shows where it would land (a side of a leaf, its tab
// group, or a whole edge of the workspace) and, pulled out of the window or onto the pop-out
// target, opens the panel in a window of its own. The tree logic is dock-model.ts.
//
// Each panel is rendered once into a host element of its own (a portal) that the leaf showing it
// adopts, so moving a panel to another leaf keeps its state (scroll, zoom, inputs).

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { actions } from "../../store.ts";
import { PanelBoundary } from "../ErrorBoundary.tsx";
import { Icon, type IconName } from "../Icon.tsx";
import { openPopoutWindow, PopoutPortal } from "../PopoutWindow.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { dropZoneAt, findPanelLeaf, projectDock, rootEdgeAt, zoneRect, type DockNode, type DockPanelId, type DockZone, type ProjectedLeaf, type ProjectedNode, type ProjectedSplit } from "./dock-model.ts";
import { panelInfo, type DockWorkspace } from "./dock-panels.ts";
import { dockActions, useDock, type DockDropTarget, type DockRect } from "./dock-store.ts";
import "./dock.css";

export interface DockPanelDef {
  /** The panel's content. */
  render: () => ReactNode;
  /** Shown in the tab instead of the panel's name. */
  label?: ReactNode;
  /** Counts and marks after the tab's name (an element: it may use hooks). */
  badge?: ReactNode;
  /** Extra class names on the tab button. */
  tabClass?: string;
  /** data-* attributes on the tab button. */
  tabData?: Record<string, string>;
  /** The crash notice's class (PanelBoundary). */
  className?: string;
  /** The PanelBoundary id (`window.latchworks.crashPanel`); the panel id by default. */
  boundary?: string;
  /** Size of the window it pops out into. */
  popout?: { width: number; height: number; title?: string };
}

export type DockPanelDefs = Partial<Record<DockPanelId, DockPanelDef>>;

export interface DockLayoutProps {
  ws: DockWorkspace;
  panels: DockPanelDefs;
  /** Panels the panel toggles hide (they keep their place in the tree). */
  hidden?: ReadonlySet<DockPanelId>;
  /** Hidden panels whose group stays as a slim tab bar when it sits in a column (the schematic's Results). */
  collapsed?: ReadonlySet<DockPanelId>;
  /** The tab a group shows when the app decides (the schematic's `bottomTab`). */
  activeOf?: (tabs: readonly DockPanelId[]) => DockPanelId | undefined;
  /** A tab was clicked (after the tree's own active tab is set). */
  onActivate?: (id: DockPanelId) => void;
  /** Buttons at the end of a group's tab bar. */
  headerExtra?: (leaf: { tabs: readonly DockPanelId[]; active: DockPanelId; collapsed: boolean }) => ReactNode;
  /** A double-click on a group's tab bar (not on a button). */
  onHeaderDoubleClick?: (leaf: { tabs: readonly DockPanelId[]; active: DockPanelId; collapsed: boolean }) => void;
  /** A panel shown alone, filling the workspace (defaults to the dock store's `max[ws]`). */
  max?: DockPanelId | null;
  /** Add a Full screen toggle button (and header double-click) to every dock leaf. */
  maximizable?: boolean;
  /** Draw the popped-out panels' windows here (off when the caller keeps them elsewhere). */
  popouts?: boolean;
  className?: string;
  style?: CSSProperties;
  label?: string;
}

const DRAG_THRESHOLD = 6;
const GAP = 8;
const COLLAPSED_HEAD = 40;
const EMPTY = new Set<string>();

/** A tab-bar's height and a leaf's border: what a panel's smallest size grows by. */
const HEAD_H = 34;

interface DragStart {
  id: DockPanelId;
  x: number;
  y: number;
  pointerId: number;
  el: HTMLElement;
  started: boolean;
}

function minSize(node: ProjectedNode, ws: DockWorkspace, axis: "x" | "y"): number {
  if (node.type === "leaf") {
    if (node.collapsed) return axis === "y" ? COLLAPSED_HEAD : 120;
    const own = Math.max(...node.tabs.map((t) => (axis === "x" ? panelInfo(ws, t)?.minWidth : panelInfo(ws, t)?.minHeight) ?? 80));
    return own + (axis === "y" ? HEAD_H : 0);
  }
  const along = (node.direction === "horizontal") === (axis === "x");
  const kids = node.children.map((c) => minSize(c, ws, axis));
  return along ? kids.reduce((a, b) => a + b, 0) + GAP * (kids.length - 1) : Math.max(...kids);
}

/** The panels a projected tree shows (each leaf's active tab, unless the leaf is collapsed). */
function shownPanels(node: ProjectedNode | null, out: DockPanelId[] = []): DockPanelId[] {
  if (!node) return out;
  if (node.type === "leaf") {
    if (!node.collapsed) out.push(node.activeTab);
  } else node.children.forEach((c) => shownPanels(c, out));
  return out;
}

const panelTitle = (ws: DockWorkspace, id: DockPanelId) => panelInfo(ws, id)?.title ?? id;
const canPopoutPanel = (ws: DockWorkspace, id: DockPanelId) => {
  const info = panelInfo(ws, id);
  return !info?.fixed || !!info?.popout;
};

/** Opens a docked panel in a window of its own, at the drop point when there is one. */
export function popOutPanel(ws: DockWorkspace, id: DockPanelId, def: DockPanelDef | undefined, at?: { x: number; y: number }): boolean {
  if (!canPopoutPanel(ws, id)) return false;
  if (dockActions.isPopped(ws, id)) return true;
  const title = def?.popout?.title ?? panelTitle(ws, id);
  const win = openPopoutWindow({ name: `lw-dock-${ws}-${id}`, title, width: def?.popout?.width ?? 900, height: def?.popout?.height ?? 560, left: at?.x, top: at?.y });
  if (!win) {
    actions.toast("Allow pop-ups to open this panel in a separate window.");
    return false;
  }
  dockActions.setPopped(ws, id, win);
  return true;
}

/** One popped-out panel's window. */
function PoppedPanel({ ws, id, win, def }: { ws: DockWorkspace; id: DockPanelId; win: Window; def: DockPanelDef }) {
  const back = useCallback(() => dockActions.dock(ws, id, false), [ws, id]);
  const title = def.popout?.title ?? panelTitle(ws, id);
  return (
    <PopoutPortal win={win} title={title} onDock={back} onClose={back}>
      <div className="popout-fill dock-popout-fill" data-dock-popout={id}>
        <PanelBoundary panel={`${id}-popout`} label={`${title} window`} className={def.className}>
          {def.render()}
        </PanelBoundary>
      </div>
    </PopoutPortal>
  );
}

/** The windows of a workspace's popped-out panels. They dock again when this unmounts. */
export function DockPopouts({ ws, panels }: { ws: DockWorkspace; panels: DockPanelDefs }) {
  const popped = useDock((s) => s.popped);
  useEffect(() => () => dockActions.dockAll(ws), [ws]);
  return (
    <>
      {Object.entries(popped).map(([key, win]) => {
        if (!key.startsWith(`${ws}:`)) return null;
        const id = key.slice(ws.length + 1);
        const def = panels[id];
        return def ? <PoppedPanel key={key} ws={ws} id={id} win={win} def={def} /> : null;
      })}
    </>
  );
}

export function DockLayout(props: DockLayoutProps) {
  const { ws, panels } = props;
  const tree = useDock((s) => s.trees[ws]);
  const storeMax = useDock((s) => s.max[ws]);
  const popped = useDock((s) => s.popped);
  const drag = useDock((s) => (s.drag?.ws === ws ? s.drag : null));
  const effectiveMax = props.max !== undefined ? props.max : storeMax;
  const rootRef = useRef<HTMLDivElement>(null);
  const hosts = useRef(new Map<DockPanelId, HTMLDivElement>());
  const dragStart = useRef<DragStart | null>(null);
  const suppressClick = useRef(false);
  const latest = useRef(props);
  latest.current = props;

  const hostFor = useCallback((id: DockPanelId) => {
    let h = hosts.current.get(id);
    if (!h) {
      h = document.createElement("div");
      h.className = "dock-host";
      h.dataset.dockPanel = id;
      hosts.current.set(id, h);
    }
    return h;
  }, []);

  const hidden = useMemo(() => {
    const out = new Set<string>(props.hidden ?? EMPTY);
    for (const key of Object.keys(popped)) if (key.startsWith(`${ws}:`)) out.add(key.slice(ws.length + 1));
    for (const id of new Set(tree.root ? collectTabs(tree.root) : [])) if (!panels[id]) out.add(id);
    return out;
  }, [props.hidden, popped, ws, tree, panels]);

  const collapsed = props.collapsed ?? EMPTY;
  const projected = useMemo(() => {
    let p = projectDock(tree.root, hidden, collapsed);
    const max = effectiveMax;
    if (max && !hidden.has(max)) {
      const l = findPanelLeaf(tree, max);
      if (l) p = { ...l, tabs: [max], activeTab: max, collapsed: false };
    }
    return p ? applyActive(p, props.activeOf) : null;
  }, [tree, hidden, collapsed, effectiveMax, props.activeOf]);

  const shown = shownPanels(projected);

  // ---------- dragging a tab ----------

  const hitTest = useCallback(
    (x: number, y: number, id: DockPanelId): DockDropTarget => {
      const root = rootRef.current;
      if (!root) return null;
      const view = root.ownerDocument.defaultView ?? window;
      if (x <= 2 || y <= 2 || x >= view.innerWidth - 2 || y >= view.innerHeight - 2) return canPopoutPanel(ws, id) ? { kind: "popout" } : null;
      const rr = rect(root.getBoundingClientRect());
      const leaves = [...root.querySelectorAll<HTMLElement>("[data-dock-leaf]")].filter((el) => el.closest(".dock-root") === root);
      const leafTarget = (el: HTMLElement, zone: DockZone): DockDropTarget => {
        const tabs = (el.dataset.dockTabs ?? "").split(" ").filter(Boolean);
        const own = tabs.includes(id);
        if (own && (zone === "center" || tabs.length === 1)) return null;
        const r = rect(el.getBoundingClientRect());
        return { kind: "leaf", leafId: el.dataset.dockLeaf!, zone, rect: r, zoneRect: zoneRect(r, zone, 0.5) };
      };
      // Over a group's tab bar: join that group.
      for (const el of leaves) {
        const head = el.querySelector<HTMLElement>("[data-dock-head]")?.getBoundingClientRect();
        if (head && x >= head.left && x <= head.right && y >= head.top && y <= head.bottom) return leafTarget(el, "center");
      }
      const edge = rootEdgeAt(rr, x, y, 10);
      if (edge) return { kind: "root", edge, rect: rr, zoneRect: zoneRect(rr, edge, 0.25) };
      for (const el of leaves) {
        const r = el.getBoundingClientRect();
        if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
        const zone = dropZoneAt(rect(r), x, y, 0.2);
        return zone ? leafTarget(el, zone) : null;
      }
      return null;
    },
    [ws],
  );

  const endDrag = useCallback(() => {
    const s = dragStart.current;
    dragStart.current = null;
    try {
      if (s?.el.hasPointerCapture(s.pointerId)) s.el.releasePointerCapture(s.pointerId);
    } catch {
      /* the tab is gone */
    }
    if (useDock.getState().drag) dockActions.setDrag(null);
    (rootRef.current?.ownerDocument ?? document).body.classList.remove("dock-dragging");
  }, []);

  useEffect(() => {
    const move = (e: PointerEvent) => {
      const s = dragStart.current;
      if (!s || e.pointerId !== s.pointerId) return;
      if (!s.started) {
        if (Math.hypot(e.clientX - s.x, e.clientY - s.y) < DRAG_THRESHOLD) return;
        s.started = true;
        try {
          s.el.setPointerCapture(s.pointerId);
        } catch {
          /* still works inside the window */
        }
        (rootRef.current?.ownerDocument ?? document).body.classList.add("dock-dragging");
      }
      e.preventDefault();
      dockActions.setDrag({ ws, panelId: s.id, title: panelTitle(ws, s.id), x: e.clientX, y: e.clientY, target: hitTest(e.clientX, e.clientY, s.id) });
    };
    const up = (e: PointerEvent) => {
      const s = dragStart.current;
      if (!s || e.pointerId !== s.pointerId) return;
      if (!s.started) {
        dragStart.current = null;
        return;
      }
      suppressClick.current = true;
      setTimeout(() => (suppressClick.current = false), 0);
      const target = hitTest(e.clientX, e.clientY, s.id);
      endDrag();
      if (!target) return;
      if (target.kind === "popout") popOutPanel(ws, s.id, latest.current.panels[s.id], { x: e.screenX, y: e.screenY });
      else if (target.kind === "root") dockActions.dockAtEdge(ws, s.id, target.edge);
      else dockActions.move(ws, s.id, target.leafId, target.zone);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && dragStart.current?.started) {
        e.preventDefault();
        e.stopPropagation();
        suppressClick.current = true;
        setTimeout(() => (suppressClick.current = false), 0);
        endDrag();
      }
    };
    const cancel = (e: PointerEvent) => dragStart.current?.pointerId === e.pointerId && endDrag();
    const click = (e: MouseEvent) => {
      if (!suppressClick.current) return;
      e.preventDefault();
      e.stopPropagation();
    };
    // The workspace may be drawn in a pop-out window (the layout's): listen to the window it is in.
    const view = rootRef.current?.ownerDocument.defaultView ?? window;
    view.addEventListener("pointermove", move);
    view.addEventListener("pointerup", up);
    view.addEventListener("pointercancel", cancel);
    view.addEventListener("keydown", key, true);
    view.addEventListener("click", click, true);
    return () => {
      view.removeEventListener("pointermove", move);
      view.removeEventListener("pointerup", up);
      view.removeEventListener("pointercancel", cancel);
      view.removeEventListener("keydown", key, true);
      view.removeEventListener("click", click, true);
      endDrag();
    };
  }, [ws, hitTest, endDrag]);

  const startTabDrag = (id: DockPanelId, e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("[data-dock-nodrag]")) return;
    dragStart.current = { id, x: e.clientX, y: e.clientY, pointerId: e.pointerId, el: e.currentTarget, started: false };
  };

  const clickTab = (id: DockPanelId) => {
    if (suppressClick.current) return;
    dockActions.activate(ws, id);
    latest.current.onActivate?.(id);
  };

  const target = drag?.target ?? null;
  const ghostLeafId = target?.kind === "leaf" && target.zone === "center" ? target.leafId : null;
  const ctx: DockCtxValue = { ws, panels, hostFor, startTabDrag, clickTab, dragging: drag?.panelId ?? null, ghostLeafId, latest };
  const hasPopped = Object.keys(popped).some((k) => k.startsWith(`${ws}:`));
  return (
    <div
      ref={rootRef}
      className={`dock-root${drag ? " dragging" : ""}${props.className ? ` ${props.className}` : ""}`}
      style={props.style}
      data-dock-ws={ws}
      aria-label={props.label}
    >
      <DockCtx.Provider value={ctx}>
        {projected ? (
          <DockNodeView node={projected} />
        ) : (
          <div className="dock-empty">
            <p>Every panel is hidden or in its own window.</p>
            {hasPopped && (
              <button className="ghost small" onClick={() => dockActions.dockAll(ws)}>
                <Icon name="dockIn" size={12} /> Dock panels back
              </button>
            )}
          </div>
        )}
        {shown.map((id) => {
          const def = panels[id];
          if (!def) return null;
          return createPortal(
            <PanelBoundary panel={def.boundary ?? id} label={panelTitle(ws, id)} className={def.className}>
              {def.render()}
            </PanelBoundary>,
            hostFor(id),
            id,
          );
        })}
      </DockCtx.Provider>
      {drag && (
        <>
          {target && target.kind !== "popout" &&
            (target.kind === "leaf" && target.zone === "center" ? (
              <div className="dock-drop dock-drop-center" style={fixedRect(target.rect)} />
            ) : (() => {
              const edge = target.kind === "root" ? target.edge : (target.zone as Exclude<DockZone, "center">);
              return <div className={`dock-drop dock-drop-edge dock-drop-edge-${edge}`} style={edgeRect(target.rect, edge)} />;
            })())}
          <div
            className={`dock-ghost${target?.kind === "popout" ? " popout" : ""}`}
            style={{
              left: Math.max(8, Math.min(drag.x + 14, (typeof window !== "undefined" ? window.innerWidth : 1440) - 190)),
              top: drag.y > (typeof window !== "undefined" ? window.innerHeight : 900) - 44 ? drag.y - 36 : drag.y + 12,
            }}
          >
            <Icon name={target?.kind === "popout" ? "popout" : ((panelInfo(ws, drag.panelId)?.icon ?? "sheet") as IconName)} size={13} />
            <span>{drag.title}</span>
            {target && <span className="dock-ghost-hint">{target.kind === "popout" ? "Pop out" : dropLabel(target)}</span>}
          </div>
        </>
      )}
      {props.popouts !== false && <DockPopouts ws={ws} panels={panels} />}
    </div>
  );
}


// ---------- drawing ----------

interface DockCtxValue {
  ws: DockWorkspace;
  panels: DockPanelDefs;
  hostFor: (id: DockPanelId) => HTMLDivElement;
  startTabDrag: (id: DockPanelId, e: React.PointerEvent<HTMLElement>) => void;
  clickTab: (id: DockPanelId) => void;
  dragging: DockPanelId | null;
  ghostLeafId: string | null;
  latest: { current: DockLayoutProps };
}

const DockCtx = createContext<DockCtxValue | null>(null);
const useDockCtx = () => useContext(DockCtx)!;

/** Drag and pop-out hooks for a frameless panel (e.g. Schematic/Layout notch, RTL editor bar); null when popped out. */
export function useDockPanelDrag(id: DockPanelId): { ws: DockWorkspace; onPointerDown: (e: React.PointerEvent<HTMLElement>) => void; popOut: () => void; alone: boolean } | null {
  const ctx = useContext(DockCtx);
  const tree = useDock((s) => (ctx ? s.trees[ctx.ws] : null));
  if (!ctx) return null;
  const leaf = tree ? findPanelLeaf(tree, id) : null;
  const alone = !leaf || leaf.tabs.length <= 1;
  return {
    ws: ctx.ws,
    onPointerDown: (e) => ctx.startTabDrag(id, e),
    popOut: () => popOutPanel(ctx.ws, id, ctx.panels[id]),
    alone,
  };
}

/** Full-screen toggle button for any dock panel (defaults to `dockActions.toggleMax(ws, id)`). */
export function DockMaxButton(props: { ws: DockWorkspace; id: DockPanelId; label: string; on?: boolean; onToggle?: () => void; side?: "bottom" | "top" | "left" }) {
  const storeOn = useDock((s) => s.max[props.ws] === props.id);
  const on = props.on !== undefined ? props.on : storeOn;
  const toggle = props.onToggle ?? (() => dockActions.toggleMax(props.ws, props.id));
  const title = on ? `Restore ${props.label}` : `Maximise ${props.label}`;
  return (
    <Tooltip title={title} hint={on ? "Return all workspace panels to their normal size" : "Expand this pane to fill the workspace"} side={props.side}>
      <button className="icon small" aria-label={title} aria-pressed={on} onClick={toggle}>
        <Icon name={on ? "restore" : "maximize"} size={13} />
      </button>
    </Tooltip>
  );
}

/**
 * Sculpted top-right gray S-curve notch for full-bleed canvas panels (Schematic and Layout):
 * exposes the same 34px `--shell` topbar with a drag grip, Full screen, and Pop out. Grabbing
 * anywhere on the notch drags the panel in the dock (or past the window edge to pop out).
 */
export function DockNotch(props: { id: DockPanelId; label: string; max?: boolean; onToggleMax?: () => void }) {
  const dock = useDockPanelDrag(props.id);
  if (!dock || !dock.alone) return null;
  const title = panelTitle(dock.ws, props.id);
  const low = props.label;
  return (
    <div
      className="sheet-notch draggable"
      role="toolbar"
      aria-label={`${title} controls`}
      title={`Drag to move ${title}, or past the window edge to pop out`}
      data-dock-drag={props.id}
      onPointerDown={dock.onPointerDown}
    >
      <svg className="sheet-notch-curve" viewBox="0 0 22 34" preserveAspectRatio="none" aria-hidden="true">
        <path className="sheet-notch-fill" d="M 0 0 L 22 0 L 22 34 C 11 34, 11 0, 0 0 Z" />
        <path className="sheet-notch-stroke" d="M 0 0.5 C 11 0.5, 11 33.5, 22 33.5" />
      </svg>
      <div className="sheet-notch-bar">
        <span className="sheet-notch-grip" aria-hidden="true">
          <Icon name="grip" size={12} />
        </span>
        <DockMaxButton ws={dock.ws} id={props.id} label={low} on={props.max} onToggle={props.onToggleMax} side="bottom" />
        <Tooltip title={`Pop out ${low}`} hint={`Show the ${low} in a separate window (for a second monitor)`} side="bottom">
          <button className="icon small dock-pop" aria-label={`Pop out ${low}`} data-popout={props.id} onClick={dock.popOut}>
            <Icon name="popout" size={13} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}

function DockNodeView({ node }: { node: ProjectedNode }) {
  return node.type === "leaf" ? <Leaf node={node} /> : <Split node={node} />;
}

function Split({ node }: { node: ProjectedSplit }) {
  const { ws } = useDockCtx();
  const ref = useRef<HTMLDivElement>(null);
  const horizontal = node.direction === "horizontal";
  const open = node.children.map((c) => !(c.type === "leaf" && c.collapsed));
  const openTotal = node.sizes.reduce((a, s, i) => a + (open[i] ? s : 0), 0) || 1;
  const startResize = (k: number, e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const el = ref.current;
    if (!el) return;
    const kids = [...el.children].filter((c) => (c as HTMLElement).dataset.dockChild !== undefined) as HTMLElement[];
    const a = kids[k]?.getBoundingClientRect();
    const b = kids[k + 1]?.getBoundingClientRect();
    if (!a || !b) return;
    e.preventDefault();
    const axis = horizontal ? "x" : "y";
    const pa = horizontal ? a.width : a.height;
    const pb = horizontal ? b.width : b.height;
    const minA = minSize(node.children[k], ws, axis);
    const minB = minSize(node.children[k + 1], ws, axis);
    const start = horizontal ? e.clientX : e.clientY;
    const sizes = [...node.sizes];
    const pair = sizes[k] + sizes[k + 1];
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    document.body.classList.add(horizontal ? "resizing-x" : "resizing-y");
    const move = (ev: PointerEvent) => {
      const d = (horizontal ? ev.clientX : ev.clientY) - start;
      const total = pa + pb;
      if (total <= 0) return;
      const lo = Math.min(minA, total / 2);
      const hi = total - Math.min(minB, total / 2);
      const na = Math.max(lo, Math.min(hi, pa + d));
      const next = [...sizes];
      next[k] = (pair * na) / total;
      next[k + 1] = pair - next[k];
      dockActions.resize(ws, node.id, node.indices, next);
    };
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
      document.body.classList.remove("resizing-x", "resizing-y");
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  };
  const out: ReactNode[] = [];
  node.children.forEach((c, i) => {
    if (i > 0) {
      const resizable = open[i - 1] && open[i];
      out.push(
        resizable ? (
          <div
            key={`s${i}`}
            className={`dock-splitter splitter ${horizontal ? "splitter-x" : "splitter-y"}`}
            role="separator"
            aria-orientation={horizontal ? "vertical" : "horizontal"}
            aria-label={`Resize ${describe(node.children[i - 1], ws)} and ${describe(c, ws)}`}
            title="Drag to resize; double-click to reset"
            data-dock-splitter={node.id}
            onPointerDown={(e) => startResize(i - 1, e)}
            onDoubleClick={() => dockActions.resetSplit(ws, node.id)}
          />
        ) : (
          <div key={`s${i}`} className={`dock-gap ${horizontal ? "dock-gap-x" : "dock-gap-y"}`} />
        ),
      );
    }
    const style: CSSProperties = open[i] ? { flex: `${node.sizes[i] / openTotal} 1 0px`, [horizontal ? "minWidth" : "minHeight"]: minSize(c, ws, horizontal ? "x" : "y") } : { flex: "none" };
    out.push(
      <div key={c.id} className="dock-child" data-dock-child="" style={style}>
        <DockNodeView node={c} />
      </div>,
    );
  });
  return (
    <div ref={ref} className={`dock-split dock-${node.direction}`} data-dock-split={node.id}>
      {out}
    </div>
  );
}

function Leaf({ node }: { node: ProjectedLeaf }) {
  const { ws, panels, hostFor, startTabDrag, clickTab, dragging, ghostLeafId, latest } = useDockCtx();
  const bodyRef = useRef<HTMLDivElement>(null);
  const active = node.activeTab;
  const info = panelInfo(ws, active);
  const alone = node.tabs.length === 1;
  const headless = alone && !!info?.fixed && !node.collapsed;
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || node.collapsed) return;
    const host = hostFor(active);
    body.appendChild(host);
    return () => {
      if (host.parentNode === body) body.removeChild(host);
    };
  }, [active, node.collapsed, hostFor]);
  const hasResults = node.tabs.some((t) => panels[t]?.tabClass?.split(" ").includes("btab"));
  const leafInfo = { tabs: node.tabs, active, collapsed: node.collapsed };
  const canPop = canPopoutPanel(ws, active) && !node.collapsed;
  const names = node.tabs.map((t) => panelTitle(ws, t)).join(", ");
  const onHeadDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button, input, select")) return;
    if (latest.current.onHeaderDoubleClick) latest.current.onHeaderDoubleClick(leafInfo);
    else if (latest.current.maximizable) {
      if (node.collapsed) latest.current.onActivate?.(active);
      dockActions.toggleMax(ws, active);
    }
  };
  return (
    <section className={`dock-leaf card${node.collapsed ? " collapsed" : ""}${headless ? " headless" : ""}`} data-dock-leaf={node.id} data-dock-tabs={node.tabs.join(" ")} aria-label={names}>
      {!headless && (
        <div className={`dock-head${hasResults ? " bottom-bar" : ""}`} data-dock-head="" onDoubleClick={onHeadDoubleClick}>
          <div className="dock-tabs bottom-tabs" role="tablist" aria-label={names}>
            {node.tabs.map((t) => {
              const def = panels[t];
              const on = t === active && !node.collapsed;
              const data = Object.fromEntries(Object.entries(def?.tabData ?? {}).map(([k, v]) => [`data-${k}`, v]));
              return (
                <button
                  key={t}
                  role="tab"
                  aria-selected={on}
                  className={`dock-tab${def?.tabClass ? ` ${def.tabClass}` : ""}${on ? " on" : ""}${dragging === t ? " dragging" : ""}`}
                  title={`${panelTitle(ws, t)}: drag to move it, or out of the window to pop it out`}
                  data-dock-tab={t}
                  {...data}
                  onPointerDown={(e) => startTabDrag(t, e)}
                  onClick={() => clickTab(t)}
                >
                  <Icon name={(panelInfo(ws, t)?.icon ?? "sheet") as IconName} size={14} />
                  <span className="btab-label dock-tab-label">{def?.label ?? panelTitle(ws, t)}</span>
                  {def?.badge}
                </button>
              );
            })}
            {ghostLeafId === node.id && dragging && (
              <span className="dock-tab dock-tab-ghost" aria-hidden data-dock-ghost-tab="">
                <Icon name={(panelInfo(ws, dragging)?.icon ?? "sheet") as IconName} size={14} />
                <span className="dock-tab-label">{panelTitle(ws, dragging)}</span>
              </span>
            )}
          </div>
          <span className="spacer" />
          <span className="dock-head-end" data-dock-nodrag="">
            {latest.current.headerExtra?.(leafInfo)}
            {latest.current.maximizable && !node.collapsed && <DockMaxButton ws={ws} id={active} label={panelTitle(ws, active).toLowerCase()} />}
            {canPop && (
              <Tooltip title={`Pop out ${panelTitle(ws, active)}`} hint="Show it in a separate window (for a second monitor); or drag its tab out of the window">
                <button className="icon small dock-pop" aria-label={`Pop out ${panelTitle(ws, active)}`} data-popout={panels[active]?.tabClass?.split(" ").includes("btab") ? "results" : active} onClick={() => popOutPanel(ws, active, panels[active])}>
                  <Icon name="popout" size={13} />
                </button>
              </Tooltip>
            )}
          </span>
        </div>
      )}
      {!node.collapsed && <div className="dock-leaf-body" ref={bodyRef} />}
    </section>
  );
}

function collectTabs(node: DockNode): DockPanelId[] {
  return node.type === "leaf" ? node.tabs : node.children.flatMap(collectTabs);
}

function applyActive(node: ProjectedNode, activeOf?: (tabs: readonly DockPanelId[]) => DockPanelId | undefined): ProjectedNode {
  if (!activeOf) return node;
  if (node.type === "leaf") {
    const want = activeOf(node.tabs);
    return want && node.tabs.includes(want) && want !== node.activeTab ? { ...node, activeTab: want } : node;
  }
  return { ...node, children: node.children.map((c) => applyActive(c, activeOf)) };
}

function describe(node: ProjectedNode, ws: DockWorkspace): string {
  return node.type === "leaf" ? panelTitle(ws, node.activeTab) : node.children.map((c) => describe(c, ws)).join(" and ");
}

const rect = (r: DOMRect): DockRect => ({ left: r.left, top: r.top, width: r.width, height: r.height });
const fixedRect = (r: DockRect): CSSProperties => ({ left: r.left, top: r.top, width: r.width, height: r.height });

/** A slim highlight band flush with one edge of `r` (avoids slicing across card contents). */
function edgeRect(r: DockRect, edge: "left" | "right" | "top" | "bottom"): CSSProperties {
  const band = 28;
  switch (edge) {
    case "left":
      return { left: r.left, top: r.top, width: Math.min(band, r.width), height: r.height };
    case "right":
      return { left: r.left + r.width - Math.min(band, r.width), top: r.top, width: Math.min(band, r.width), height: r.height };
    case "top":
      return { left: r.left, top: r.top, width: r.width, height: Math.min(band, r.height) };
    case "bottom":
      return { left: r.left, top: r.top + r.height - Math.min(band, r.height), width: r.width, height: Math.min(band, r.height) };
  }
}

function dropLabel(t: Exclude<DockDropTarget, null | { kind: "popout" }>): string {
  if (t.kind === "root") return `Dock ${t.edge}`;
  return t.zone === "center" ? "Add tab" : `Split ${t.zone}`;
}

// The strip of open projects above the title row, one tab per project, as in a browser: click to
// show one, × or a middle click to close it, + to open or create another. Dragging a tab along
// the strip reorders it; pulling it down out of the strip (or out of the window) and letting go
// opens that project in a window of its own. Right-click for Open in new window, Move to window,
// Close tab and Close other tabs. The tab logic is store/project-tabs.ts.

import { useEffect, useRef, useState } from "react";
import { actions, projectTabs, useApp, type ProjectTabMeta } from "../store.ts";
import { moveTabToWindow } from "../store/project-tabs-window.ts";
import { useWindows } from "../window-bus.ts";
import { ContextMenu } from "./ContextMenu.tsx";
import type { MenuEntry } from "./context-menu-logic.ts";
import { Icon } from "./Icon.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { insertionIndex, isTearOff } from "./project-tab-drag.ts";
import "./project-tabs.css";

const DRAG_THRESHOLD = 6;

interface TabDrag {
  id: string;
  from: number;
  pointerId: number;
  x: number;
  y: number;
  el: HTMLElement;
  started: boolean;
}

interface DragView {
  id: string;
  dx: number;
  x: number;
  y: number;
  tearing: boolean;
  insertAt: number;
  insertX: number | null;
}

const run = (p: Promise<unknown>) => void p.catch((e: Error) => actions.toast(e.message));

export function ProjectTabBar() {
  const tabs = projectTabs.store((s) => s.tabs);
  const activeTabId = projectTabs.store((s) => s.activeTabId);
  const running = useApp((s) => s.sim.status === "running");
  const peers = useWindows((s) => s.peers);
  const stripRef = useRef<HTMLDivElement>(null);
  const drag = useRef<TabDrag | null>(null);
  const suppress = useRef(false);
  const [view, setView] = useState<DragView | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; tab: ProjectTabMeta } | null>(null);

  useEffect(() => {
    const geometry = (id: string) => {
      const strip = stripRef.current;
      if (!strip) return null;
      const els = [...strip.querySelectorAll<HTMLElement>("[data-project-tab]")];
      const others = els.filter((el) => el.dataset.projectTab !== id).map((el) => el.getBoundingClientRect());
      return { strip: strip.getBoundingClientRect(), others };
    };
    const end = () => {
      const d = drag.current;
      drag.current = null;
      try {
        if (d?.el.hasPointerCapture(d.pointerId)) d.el.releasePointerCapture(d.pointerId);
      } catch {
        /* gone */
      }
      document.body.classList.remove("ptab-dragging");
      setView(null);
    };
    const move = (e: PointerEvent) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.pointerId) return;
      if (!d.started) {
        if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < DRAG_THRESHOLD) return;
        d.started = true;
        try {
          d.el.setPointerCapture(d.pointerId);
        } catch {
          /* still works inside the window */
        }
        document.body.classList.add("ptab-dragging");
      }
      const g = geometry(d.id);
      if (!g) return;
      const tearing = isTearOff({ x: e.clientX, y: e.clientY }, g.strip, { width: window.innerWidth, height: window.innerHeight });
      const insertAt = insertionIndex(g.others.map((r) => r.left + r.width / 2), e.clientX);
      const insertX = g.others.length === 0 ? null : insertAt < g.others.length ? g.others[insertAt].left - g.strip.left - 1 : g.others[g.others.length - 1].right - g.strip.left + 1;
      setView({ id: d.id, dx: e.clientX - d.x, x: e.clientX, y: e.clientY, tearing, insertAt, insertX });
    };
    const up = (e: PointerEvent) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.pointerId) return;
      if (!d.started) {
        drag.current = null;
        return;
      }
      suppress.current = true;
      setTimeout(() => (suppress.current = false), 0);
      const g = geometry(d.id);
      const tearing = g ? isTearOff({ x: e.clientX, y: e.clientY }, g.strip, { width: window.innerWidth, height: window.innerHeight }) : false;
      const to = g ? insertionIndex(g.others.map((r) => r.left + r.width / 2), e.clientX) : d.from;
      end();
      if (tearing) run(projectTabs.detach(d.id, { x: e.screenX, y: e.screenY }));
      else if (to !== d.from) projectTabs.reorder(d.from, to);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && drag.current?.started) {
        e.preventDefault();
        e.stopPropagation();
        suppress.current = true;
        setTimeout(() => (suppress.current = false), 0);
        end();
      }
    };
    const cancel = (e: PointerEvent) => drag.current?.pointerId === e.pointerId && end();
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      end();
    };
  }, []);

  const close = (t: ProjectTabMeta) => run(projectTabs.close(t.id, { confirm: true, running: running && t.id === activeTabId }));
  const otherWindows = Object.values(peers);

  const menuItems = (t: ProjectTabMeta): MenuEntry[] => [
    {
      id: "tab-new-window",
      label: "Open in new window",
      icon: "popout",
      disabled: tabs.length < 2 || !t.dir,
      disabledReason: !t.dir ? "A project from a live session has no folder: use Save a copy first" : "This is the window's only project",
      onClick: () => run(projectTabs.detach(t.id)),
    },
    otherWindows.length > 0 && {
      id: "tab-move-window",
      label: "Move to window",
      icon: "dockIn",
      disabled: !t.dir,
      disabledReason: "A project from a live session has no folder: use Save a copy first",
      submenu: otherWindows.map((w) => ({
        id: `tab-move-${w.id}`,
        label: w.projects.length ? w.projects.map((p) => p.name).join(", ") : w.title || "Start screen",
        onClick: () => run(moveTabToWindow(t.id, w.id)),
      })),
    },
    { type: "divider" },
    { id: "tab-close", label: "Close tab", icon: "close", onClick: () => close(t) },
    {
      id: "tab-close-others",
      label: "Close other tabs",
      disabled: tabs.length < 2,
      disabledReason: "No other project is open in this window",
      onClick: () => run(projectTabs.closeOthers(t.id)),
    },
  ];

  const dragged = view ? tabs.find((t) => t.id === view.id) : null;
  // Show a muted PDK suffix only when the open tabs mix different processes (always in the tooltip).
  const mixedPdk = new Set(tabs.map((t) => t.pdk)).size > 1;
  return (
    <nav className={`ptabs${view ? " dragging" : ""}`} ref={stripRef} role="tablist" aria-label="Open projects" data-project-tabs="">
      {tabs.map((t, i) => {
        const on = t.id === activeTabId;
        const isDragged = view?.id === t.id;
        const status = !t.dir ? "live" : t.saveState === "error" ? "error" : t.saveState === "saved" ? null : "unsaved";
        return (
          <div
            key={t.id}
            role="tab"
            aria-selected={on}
            tabIndex={on ? 0 : -1}
            className={`ptab${on ? " on" : ""}${tabs.length > 1 ? " multi" : ""}${isDragged ? (view.tearing ? " tearing" : " lifted") : ""}`}
            style={isDragged && !view.tearing ? { transform: `translateX(${view.dx}px)` } : undefined}
            data-project-tab={t.id}
            title={t.dir ? `${t.name} · ${t.pdk.toUpperCase()}\n${t.dir}\nDrag to reorder; drag down out of the bar to open in a new window` : `${t.name} · ${t.pdk.toUpperCase()} (live session, not saved on this computer)`}
            onPointerDown={(e) => {
              if (e.button !== 0 || (e.target as HTMLElement).closest(".ptab-close")) return;
              drag.current = { id: t.id, from: i, pointerId: e.pointerId, x: e.clientX, y: e.clientY, el: e.currentTarget, started: false };
            }}
            onClick={() => !suppress.current && !on && run(projectTabs.activate(t.id))}
            onAuxClick={(e) => {
              if (e.button !== 1) return;
              e.preventDefault();
              close(t);
            }}
            onMouseDown={(e) => e.button === 1 && e.preventDefault()}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ x: e.clientX, y: e.clientY, tab: t });
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowLeft") run(projectTabs.cycle(e.key === "ArrowRight" ? 1 : -1));
            }}
          >
            {status && <span className={`ptab-dot ${status}`} aria-label={status === "live" ? "Live session" : status === "error" ? "Could not save" : "Saving"} />}
            <span className="ptab-name">{t.name}</span>
            {mixedPdk && <span className="ptab-pdk">{t.pdk}</span>}
            <button
              className="ptab-close"
              aria-label={`Close ${t.name}`}
              title={`Close ${t.name} (middle-click closes too)`}
              onClick={(e) => {
                e.stopPropagation();
                close(t);
              }}
            >
              <Icon name="close" size={10} />
            </button>
          </div>
        );
      })}
      <Tooltip title="Open another project" hint="Open or create a project in a new tab; this one stays open">
        <button className="ptab-add icon small" aria-label="Open another project" data-project-tab-add="" onClick={() => actions.showBackstage("start")}>
          <Icon name="plus" size={13} />
        </button>
      </Tooltip>
      {view && !view.tearing && view.insertX !== null && <span className="ptab-insert" style={{ left: view.insertX }} aria-hidden />}
      {view?.tearing && dragged && (
        <div className="ptab-tear" style={{ left: view.x + 12, top: view.y + 10 }} aria-hidden>
          <div className="ptab-tear-head">
            <span className="ptab-tear-tab">{dragged.name}</span>
          </div>
          <div className="ptab-tear-body">
            <Icon name="popout" size={15} />
            <span>{tabs.length < 2 ? `${dragged.name} is the only project here` : `Drop to open ${dragged.name} in a new window`}</span>
          </div>
        </div>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.tab)} label={`${menu.tab.name} tab`} onClose={() => setMenu(null)} />}
    </nav>
  );
}

// Real separate OS/browser window backed by a React portal: shares the live Zustand stores,
// CSS stylesheets (including Vite HMR updates), and light/dark theme with the main window so
// users can Cmd+Tab / Alt+Tab between windows or move tool windows onto a second monitor.

import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon.tsx";
import { closePopoutWindow, openPopoutWindow, popoutPosition, syncHead, untrackPopoutWindow } from "./popout-window.ts";

export { closePopoutWindow, openPopoutWindow, popoutPosition };

/** Portals React content into an already-opened OS popup window and keeps styles/theme live. */
export function PopoutPortal(props: {
  win: Window;
  title: string;
  onDock: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { win, title, onDock, onClose, children } = props;
  const [mount, setMount] = useState<HTMLElement | null>(() => {
    try {
      return win.closed ? null : (win.document.getElementById("popout-root") ?? win.document.body);
    } catch {
      return null;
    }
  });

  useEffect(() => {
    if (win.closed) {
      onClose();
      return;
    }
    const doc = win.document;
    doc.title = `${title} — Latchworks`;
    const target = doc.getElementById("popout-root") ?? doc.body;
    setMount(target);
    syncHead(doc);

    const headObs = new MutationObserver(() => {
      if (!win.closed) syncHead(doc);
    });
    headObs.observe(document.head, { childList: true, subtree: true, characterData: true });
    const themeObs = new MutationObserver(() => {
      if (!win.closed) {
        const theme = document.documentElement.dataset.theme;
        if (theme) doc.documentElement.dataset.theme = theme;
        else delete doc.documentElement.dataset.theme;
      }
    });
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    let closed = false;
    const handleUnload = () => {
      if (closed) return;
      closed = true;
      untrackPopoutWindow(win);
      onClose();
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Only close on Escape if focus isn't inside an open select/menu
        if (doc.querySelector(".select-menu, .menu")) return;
        e.preventDefault();
        closePopoutWindow(win);
        handleUnload();
      }
    };
    win.addEventListener("beforeunload", handleUnload);
    win.addEventListener("pagehide", handleUnload);
    win.addEventListener("keydown", handleKey);
    // Some native webviews destroy a pop-out window without firing beforeunload; poll win.closed as a fallback.
    const poll = window.setInterval(() => {
      if (win.closed) handleUnload();
    }, 500);
    return () => {
      window.clearInterval(poll);
      headObs.disconnect();
      themeObs.disconnect();
      win.removeEventListener("beforeunload", handleUnload);
      win.removeEventListener("pagehide", handleUnload);
      win.removeEventListener("keydown", handleKey);
    };
  }, [win, title, onClose]);

  if (!mount || win.closed) return null;

  return createPortal(
    <div className="popout-shell">
      <div className="popout-bar">
        <b>{title}</b>
        <span className="spacer" />
        <button className="ghost small popout-dock-btn" title="Dock back into main window" onClick={() => { closePopoutWindow(win); onDock(); }}>
          <Icon name="dockIn" size={12} /> Dock
        </button>
      </div>
      <div className="popout-body">{children}</div>
    </div>,
    mount,
  );
}

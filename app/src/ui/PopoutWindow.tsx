// Real separate OS/browser window backed by a React portal: shares the live Zustand stores,
// CSS stylesheets (including Vite HMR updates), and light/dark theme with the main window so
// users can Cmd+Tab / Alt+Tab between windows or move tool windows onto a second monitor.

import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon.tsx";

const openWindows = new Set<Window>();
let unloadBound = false;

function bindMainUnload() {
  if (unloadBound || typeof window === "undefined") return;
  unloadBound = true;
  window.addEventListener("beforeunload", () => {
    for (const w of openWindows) {
      try {
        if (!w.closed) w.close();
      } catch {
        /* ignore */
      }
    }
    openWindows.clear();
  });
}

/** Sync stylesheets and data-theme from the main document into a popped-out child document. */
function syncHead(childDoc: Document) {
  const theme = document.documentElement.dataset.theme;
  if (theme) childDoc.documentElement.dataset.theme = theme;
  else delete childDoc.documentElement.dataset.theme;

  // Replace cloned style/link nodes cleanly so Vite HMR edits propagate live.
  const existing = childDoc.head.querySelectorAll("[data-lw-synced]");
  existing.forEach((n) => n.remove());
  for (const node of document.head.querySelectorAll('link[rel="stylesheet"], style')) {
    const clone = node.cloneNode(true) as HTMLElement;
    if (node.tagName === "LINK") {
      (clone as HTMLLinkElement).href = (node as HTMLLinkElement).href;
    }
    clone.setAttribute("data-lw-synced", "1");
    childDoc.head.appendChild(clone);
  }
}

/**
 * Opens a separate OS-level popup window synchronously inside a user click handler so browsers
 * never block it. Returns null if the browser blocks pop-ups.
 */
export function openPopoutWindow(opts: { name: string; title: string; width: number; height: number }): Window | null {
  if (typeof window === "undefined") return null;
  const w = Math.max(360, Math.min(opts.width, window.screen.availWidth - 40));
  const h = Math.max(300, Math.min(opts.height, window.screen.availHeight - 60));
  const left = Math.round(window.screenX + Math.max(24, (window.outerWidth - w) / 2));
  const top = Math.round(window.screenY + Math.max(24, (window.outerHeight - h) / 2));
  const features = `popup=yes,resizable=yes,scrollbars=yes,width=${w},height=${h},left=${left},top=${top}`;
  const child = window.open("about:blank", opts.name, features);
  if (!child) return null;

  bindMainUnload();
  openWindows.add(child);
  const doc = child.document;
  doc.title = `${opts.title} — Latchworks`;
  doc.body.innerHTML = "";
  doc.body.className = "popout-doc-body";
  const mount = doc.createElement("div");
  mount.id = "popout-root";
  mount.style.height = "100%";
  doc.body.appendChild(mount);
  syncHead(doc);
  child.focus();
  return child;
}

/** Closes a popped-out window safely. */
export function closePopoutWindow(child: Window | null) {
  if (!child) return;
  openWindows.delete(child);
  try {
    if (!child.closed) child.close();
  } catch {
    /* ignore */
  }
}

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
      openWindows.delete(win);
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

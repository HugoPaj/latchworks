// Opening and closing separate OS/browser pop-out windows. Kept pure TypeScript (no JSX) so
// stores and Node unit tests can import `closePopoutWindow` directly; `PopoutWindow.tsx` adds
// the React portal on top.

import { claimPopoutWindow, closeNativePopoutWindow, isDesktopApp } from "../bridge.ts";

export interface NativePopoutBridge {
  isDesktop: () => boolean;
  claim: () => Promise<string | null>;
  close: (label: string) => Promise<void>;
}

const defaultNativeBridge: NativePopoutBridge = {
  isDesktop: () => isDesktopApp,
  claim: claimPopoutWindow,
  close: closeNativePopoutWindow,
};

let nativeBridge: NativePopoutBridge = defaultNativeBridge;

/** Overrides the native pop-out bridge (tests only). Pass null to restore the default. */
export function setNativePopoutBridge(bridge: NativePopoutBridge | null) {
  nativeBridge = bridge ?? defaultNativeBridge;
}

const openWindows = new Set<Window>();
const nativeLabels = new WeakMap<Window, Promise<string | null>>();
let unloadBound = false;

function bindMainUnload() {
  if (unloadBound || typeof window === "undefined") return;
  unloadBound = true;
  window.addEventListener("beforeunload", () => {
    for (const w of [...openWindows]) closePopoutWindow(w);
    openWindows.clear();
  });
}

function closeJsWindow(child: Window) {
  try {
    if (!child.closed) child.close();
  } catch {
    /* ignore */
  }
}

/** Forgets a pop-out window that the user closed themselves. */
export function untrackPopoutWindow(child: Window) {
  openWindows.delete(child);
  nativeLabels.delete(child);
}

/** Sync stylesheets and data-theme from the main document into a popped-out child document. */
export function syncHead(childDoc: Document) {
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

/** The part of the screen windows may use (logical px). */
function screenArea(): { left: number; top: number; width: number; height: number } {
  const sc = window.screen as Screen & { availLeft?: number; availTop?: number };
  return { left: sc.availLeft ?? 0, top: sc.availTop ?? 0, width: sc.availWidth, height: sc.availHeight };
}

/**
 * Where a new window goes: with a drop point (`left`/`top`, screen px), its title bar under the
 * pointer; else centred over this window. Kept on the screen either way.
 */
export function popoutPosition(
  win: { width: number; height: number; left?: number; top?: number },
  parent: { screenX: number; screenY: number; outerWidth: number; outerHeight: number },
  area: { left: number; top: number; width: number; height: number },
): { left: number; top: number } {
  const dropped = Number.isFinite(win.left) && Number.isFinite(win.top);
  let left = dropped ? (win.left as number) - Math.min(140, win.width / 3) : parent.screenX + Math.max(24, (parent.outerWidth - win.width) / 2);
  let top = dropped ? (win.top as number) - 18 : parent.screenY + Math.max(24, (parent.outerHeight - win.height) / 2);
  if (area.width > 0 && area.height > 0) {
    left = Math.max(area.left, Math.min(area.left + area.width - win.width, left));
    top = Math.max(area.top, Math.min(area.top + area.height - Math.min(win.height, 80), top));
  }
  return { left: Math.round(left), top: Math.round(top) };
}

/**
 * Opens a separate OS-level popup window synchronously inside a user click handler so browsers
 * never block it. Returns null if the browser blocks pop-ups.
 */
export function openPopoutWindow(opts: { name: string; title: string; width: number; height: number; left?: number; top?: number }): Window | null {
  if (typeof window === "undefined") return null;
  const w = Math.max(360, Math.min(opts.width, window.screen.availWidth - 40));
  const h = Math.max(300, Math.min(opts.height, window.screen.availHeight - 60));
  const { left, top } = popoutPosition(
    { width: w, height: h, left: opts.left, top: opts.top },
    { screenX: window.screenX, screenY: window.screenY, outerWidth: window.outerWidth, outerHeight: window.outerHeight },
    screenArea(),
  );
  const features = `popup=yes,resizable=yes,scrollbars=yes,width=${w},height=${h},left=${left},top=${top}`;
  const child = window.open("about:blank", opts.name, features);
  if (!child) return null;

  bindMainUnload();
  openWindows.add(child);
  if (nativeBridge.isDesktop() && !nativeLabels.has(child)) {
    nativeLabels.set(child, nativeBridge.claim().catch(() => null));
  }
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

/** Closes a popped-out window safely (via Tauri in the desktop app so the OS window closes too). */
export function closePopoutWindow(child: Window | null | undefined) {
  if (!child) return;
  openWindows.delete(child);
  const labelPromise = nativeLabels.get(child);
  nativeLabels.delete(child);
  if (labelPromise) {
    void labelPromise.then(async (label) => {
      if (label) {
        try {
          await nativeBridge.close(label);
          return;
        } catch {
          /* fall back to JS close below */
        }
      }
      closeJsWindow(child);
    });
    return;
  }
  closeJsWindow(child);
}
